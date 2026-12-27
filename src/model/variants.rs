//! How hard a model can think, and how its provider wants to be told. Every kind of API has words of its own.

use std::sync::LazyLock;

use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};

use super::info::{Model, Overlay, Variant};
use super::package::Package;

const EFFORTS: [&str; 3] = ["low", "medium", "high"];
const DEEP: [&str; 3] = ["low", "high", "max"];
const MAX_CLAUDE: u64 = 32_000;
const MAX_ALIBABA: u64 = 64_000;

/// What the catalog or the settings say about thinking.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Reasoning {
    supported: bool,
    toggle: bool,
    effort: Option<Vec<String>>,
    budget: Option<Budget>,
    default: Option<Usual>,
    /// The levels are those that models with this API usually have.
    #[serde(skip)]
    usual_levels: bool,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(default)]
struct Budget {
    /// Some providers use -1 for no lower limit.
    min: Option<i64>,
    max: Option<u64>,
}

/// What the provider does when nobody says anything.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
enum Usual {
    Effort {
        value: String,
    },
    Toggle {
        value: bool,
    },
    #[allow(dead_code)]
    Other(Value),
}

/// One way to control how hard a model thinks.
enum Control<'a> {
    Toggle,
    /// With the levels, if they are known.
    Effort(Option<&'a [String]>),
    Budget(Budget),
}

impl Reasoning {
    /// For a model nobody has described.
    pub fn unknown() -> Self {
        Self { supported: true, usual_levels: true, ..Self::default() }
    }

    /// For a model that has these variants at another provider.
    pub fn like(variants: &[Variant]) -> Self {
        let levels = variants.iter().map(|variant| variant.id.clone()).filter(|id| id != "thinking");
        let levels: Vec<_> = levels.collect();
        let effort = levels.iter().any(|level| level != "none").then_some(levels);
        Self { supported: !variants.is_empty(), toggle: effort.is_none(), effort, ..Self::default() }
    }

    /// The variant that is the same as saying nothing.
    pub fn usual<'a>(&self, variants: &'a [Variant]) -> Option<&'a str> {
        let id = match self.default.as_ref().filter(|_| self.supported)? {
            Usual::Effort { value } => value.as_str(),
            Usual::Toggle { value: true } => "thinking",
            Usual::Toggle { value: false } => "none",
            Usual::Other(_) => return None,
        };
        variants.iter().map(|variant| variant.id.as_str()).find(|variant| *variant == id)
    }
}

/// The ways to use `model`, spelled for the API of `package`.
pub fn of(model: &Model, package: &str, reasoning: &Reasoning) -> Vec<Variant> {
    let Some(package) = Package::find(package).filter(|_| reasoning.supported) else { return vec![] };
    let given: Option<Vec<_>> =
        reasoning.effort.as_ref().map(|levels| levels.iter().filter(|level| *level != "default").cloned().collect());
    let effort = match reasoning.usual_levels {
        true => Some(Control::Effort(None)),
        false => given.as_deref().map(|given| Control::Effort(Some(given))),
    };
    let main = effort.or(reasoning.budget.map(Control::Budget));
    let write = Dialect { model, package, only_toggle: main.is_none() };
    let toggle = if reasoning.toggle { write.spell(&Control::Toggle) } else { vec![] };
    let main = main.map_or_else(|| toggle.clone(), |main| write.spell(&main));
    let mut variants: Vec<Variant> = toggle.into_iter().filter(|variant| variant.id == "none").collect();
    for variant in main {
        if variants.iter().all(|known| known.id != variant.id) {
            variants.push(variant);
        }
    }
    variants
}

fn variant(id: &str, overlay: Overlay) -> Variant {
    Variant { id: id.to_owned(), overlay }
}

fn settings(value: Value) -> Overlay {
    Overlay::with_settings(value)
}

fn body(value: Value) -> Overlay {
    Overlay::with_body(value)
}

fn levels(given: Option<&[String]>, usual: &[&str], spell: impl Fn(&str) -> Overlay) -> Vec<Variant> {
    match given {
        Some(given) => given.iter().map(|level| variant(level, spell(level))).collect(),
        None => usual.iter().map(|level| variant(level, spell(level))).collect(),
    }
}

fn toggle(off: Overlay, on: Overlay) -> Vec<Variant> {
    vec![variant("none", off), variant("thinking", on)]
}

fn thinking(kind: &str) -> Overlay {
    settings(json!({"thinking": {"type": kind}}))
}

fn thinking_budget(tokens: u64) -> Overlay {
    settings(json!({"thinking": {"type": "enabled", "budgetTokens": tokens}}))
}

fn adaptive() -> Value {
    json!({"type": "adaptive", "display": "summarized"})
}

fn effort(level: &str) -> Overlay {
    settings(json!({"reasoningEffort": level}))
}

fn responses(given: Option<&[String]>, usual: &[&str]) -> Vec<Variant> {
    let spell = |level: &str| {
        settings(json!({
            "reasoningEffort": level,
            "reasoningSummary": "auto",
            "include": ["reasoning.encrypted_content"],
        }))
    };
    let mut variants = levels(given, usual, spell);
    for variant in variants.iter_mut().filter(|variant| variant.id == "disabled") {
        variant.id = "persistent".to_owned();
    }
    variants
}

/// Which Claude it is.
#[derive(Default)]
struct Claude {
    family: String,
    major: u32,
    minor: u32,
    /// Has to be told how many tokens it may think.
    manual: bool,
    /// Cannot stop thinking.
    always: bool,
}

impl Claude {
    fn of(id: &str) -> Self {
        static FAMILY_FIRST: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"(?i)(?:claude-)?(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[.-](\d+))?").unwrap()
        });
        static VERSION_FIRST: LazyLock<Regex> =
            LazyLock::new(|| Regex::new(r"(?i)claude-(\d+)(?:[.-](\d+))?-(opus|sonnet|haiku|fable|mythos)").unwrap());
        let number = |found: Option<regex::Match<'_>>| found.and_then(|found| found.as_str().parse().ok()).unwrap_or(0);
        let (family, major, minor) = if let Some(found) = FAMILY_FIRST.captures(id) {
            (found[1].to_lowercase(), number(found.get(2)), number(found.get(3)))
        } else if let Some(found) = VERSION_FIRST.captures(id) {
            (found[3].to_lowercase(), number(found.get(1)), number(found.get(2)))
        } else {
            (String::new(), 0, 0)
        };
        Self {
            manual: (major, minor) == (3, 7) || (major == 4 && minor < 6),
            always: ["fable", "mythos"].contains(&family.as_str()) || id.to_lowercase().contains("mythos-preview"),
            family,
            major,
            minor,
        }
    }
}

struct Dialect<'a> {
    model: &'a Model,
    package: &'static Package,
    /// Whether the model can only be told to think or not to.
    only_toggle: bool,
}

impl Dialect<'_> {
    fn id(&self) -> &str {
        self.model.name_there()
    }

    fn mentions(&self, names: &[&str]) -> bool {
        let id = self.id().to_lowercase();
        names.iter().any(|name| id.contains(name))
    }

    fn spell(&self, control: &Control<'_>) -> Vec<Variant> {
        match (self.package.provider, self.package.api) {
            ("deepseek", _) => deepseek(control),
            ("moonshotai", _) => self.moonshot(control),
            ("openrouter", _) => self.openrouter(control),
            ("vercel-ai-gateway", _) => self.vercel(control),
            ("zai", _) => self.zai(control),
            ("openai", "responses") => openai_responses(control),
            (_, "responses") => open_responses(control),
            (_, "messages") => self.anthropic(control),
            (_, "generate-content") => self.gemini(control),
            (_, "interactions") => self.google_interactions(control),
            _ => chat(control),
        }
    }

    /// Half of the most a model may think, and the most.
    fn budgets(&self, budget: Budget, ceiling: Option<u64>, spell: impl Fn(u64) -> Overlay) -> Vec<Variant> {
        let ceiling = ceiling.unwrap_or(self.model.limit.output);
        let most = budget.max.unwrap_or(ceiling.saturating_sub(1));
        let most = most.min(self.model.limit.output.saturating_sub(1)).min(ceiling.saturating_sub(1));
        if most == 0 {
            return vec![];
        }
        let high = most.div_ceil(2).max(budget.min.unwrap_or(0).max(0).unsigned_abs()).min(most);
        vec![variant("high", spell(high)), variant("max", spell(most))]
    }

    fn manual(&self) -> Option<Overlay> {
        let tokens = self.model.limit.output.saturating_sub(1).min(16_000);
        (tokens >= 1024).then(|| thinking_budget(tokens))
    }

    fn anthropic(&self, control: &Control<'_>) -> Vec<Variant> {
        let claude = Claude::of(self.id());
        let opus45 = claude.family == "opus" && (claude.major, claude.minor) == (4, 5);
        let on = || settings(json!({"thinking": adaptive()}));
        match control {
            Control::Effort(_) if claude.manual && !opus45 => {
                self.anthropic(&Control::Budget(Budget { min: Some(1024), max: None }))
            }
            Control::Effort(given) => {
                let Some(on) = (if opus45 { self.manual() } else { Some(on()) }) else { return vec![] };
                let usual: &[&str] = match (claude.major, claude.minor) {
                    (4, 6) => &["low", "medium", "high", "max"],
                    _ => &["low", "medium", "high", "xhigh", "max"],
                };
                let mut variants = levels(*given, usual, |level| match level {
                    "none" => thinking("disabled"),
                    level => {
                        let mut overlay = on.clone();
                        overlay.set("effort", level);
                        overlay
                    }
                });
                variants.retain(|variant| !claude.always || variant.id != "none");
                variants
            }
            Control::Toggle if claude.always => vec![],
            Control::Toggle => {
                let on = if claude.manual { self.manual() } else { Some(on()) };
                on.map(|on| toggle(thinking("disabled"), on)).unwrap_or_default()
            }
            Control::Budget(budget) => self.budgets(*budget, Some(MAX_CLAUDE), thinking_budget),
        }
    }

    fn moonshot(&self, control: &Control<'_>) -> Vec<Variant> {
        let can_toggle = self.mentions(&["k2.5", "k2-5", "k2.6", "k2-6"]);
        match control {
            _ if self.mentions(&["k2-thinking", "k2.7-code", "k2-7-code"]) => vec![],
            Control::Toggle | Control::Effort(None) if can_toggle => toggle(thinking("disabled"), thinking("enabled")),
            Control::Effort(given) if !can_toggle => levels(*given, &DEEP, effort),
            _ => vec![],
        }
    }

    fn openrouter(&self, control: &Control<'_>) -> Vec<Variant> {
        let with = |value: Value| settings(json!({"reasoning": value}));
        match control {
            Control::Effort(given) => levels(*given, &EFFORTS, |level| with(json!({"effort": level}))),
            Control::Toggle => reasoning_toggle(),
            Control::Budget(budget) => self.budgets(*budget, None, |tokens| with(json!({"max_tokens": tokens}))),
        }
    }

    fn vercel(&self, control: &Control<'_>) -> Vec<Variant> {
        let id = self.id();
        if id.starts_with("openai/gpt-") {
            return openai_responses(control);
        }
        if id.starts_with("spacexai/grok-") {
            return open_responses(control);
        }
        if id.starts_with("anthropic/") {
            return self.anthropic(control);
        }
        match control {
            Control::Toggle => toggle(thinking("disabled"), thinking("adaptive")),
            Control::Budget(budget) => {
                let ceiling = id.starts_with("alibaba/").then_some(MAX_ALIBABA);
                self.budgets(*budget, ceiling, thinking_budget)
            }
            control => chat(control),
        }
    }

    fn zai(&self, control: &Control<'_>) -> Vec<Variant> {
        static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"glm-?(\d+)(?:(?:[.-]|p)(\d+))?").unwrap());
        let id = self.id().to_lowercase();
        let number = |found: Option<regex::Match<'_>>| found.and_then(|found| found.as_str().parse::<u32>().ok());
        let version =
            VERSION.captures(&id).and_then(|found| Some((number(found.get(1))?, number(found.get(2)).unwrap_or(0))));
        let latest = version.is_none_or(|version| version >= (5, 3));
        let on = json!({"type": "enabled", "clear_thinking": false});
        match control {
            Control::Toggle | Control::Effort(None) if !latest && (version != Some((5, 2)) || is_toggle(control)) => {
                toggle(thinking("disabled"), settings(json!({"thinking": on})))
            }
            Control::Effort(given) => {
                let usual: &[&str] = if latest { &DEEP } else { &["high", "max"] };
                levels(*given, usual, |level| match level {
                    "none" | "minimal" => thinking("disabled"),
                    level => settings(json!({"thinking": on, "reasoningEffort": level})),
                })
            }
            _ => vec![],
        }
    }

    fn gemini(&self, control: &Control<'_>) -> Vec<Variant> {
        let with = |value: Value| settings(json!({"thinkingConfig": value}));
        match control {
            Control::Effort(given) => {
                levels(*given, &EFFORTS, |level| with(json!({"includeThoughts": true, "thinkingLevel": level})))
            }
            Control::Toggle => toggle(
                with(json!({"includeThoughts": false, "thinkingBudget": 0})),
                with(json!({"includeThoughts": true, "thinkingBudget": -1})),
            ),
            Control::Budget(budget) => {
                self.budgets(*budget, None, |tokens| with(json!({"includeThoughts": true, "thinkingBudget": tokens})))
            }
        }
    }

    fn google_interactions(&self, control: &Control<'_>) -> Vec<Variant> {
        let on = |level: &str| settings(json!({"thinkingLevel": level, "thinkingSummaries": "auto"}));
        match control {
            Control::Effort(given) => levels(*given, &EFFORTS, on),
            // Models with a budget do not take "minimal" for off.
            Control::Toggle if self.only_toggle => toggle(settings(json!({"thinkingLevel": "minimal"})), on("high")),
            _ => vec![],
        }
    }
}

fn is_toggle(control: &Control<'_>) -> bool {
    matches!(control, Control::Toggle)
}

fn chat(control: &Control<'_>) -> Vec<Variant> {
    match control {
        Control::Effort(given) => levels(*given, &EFFORTS, effort),
        _ => vec![],
    }
}

fn reasoning_toggle() -> Vec<Variant> {
    let on = |on: bool| settings(json!({"reasoning": {"enabled": on}}));
    toggle(on(false), on(true))
}

fn openai_responses(control: &Control<'_>) -> Vec<Variant> {
    match control {
        Control::Effort(given) => responses(*given, &["none", "minimal", "low", "medium", "high", "xhigh"]),
        _ => vec![],
    }
}

fn open_responses(control: &Control<'_>) -> Vec<Variant> {
    match control {
        Control::Effort(given) => responses(*given, &EFFORTS),
        _ => vec![],
    }
}

fn deepseek(control: &Control<'_>) -> Vec<Variant> {
    let on = |kind: &str| body(json!({"thinking": {"type": kind}}));
    match control {
        Control::Effort(given) => levels(*given, &DEEP, |level| match level {
            "none" => on("disabled"),
            level => {
                let mut overlay = effort(level);
                overlay.add(&on("enabled"));
                overlay
            }
        }),
        Control::Toggle => toggle(on("disabled"), on("enabled")),
        Control::Budget(_) => vec![],
    }
}
