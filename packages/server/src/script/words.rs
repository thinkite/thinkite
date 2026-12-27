//! Finds tools by words: BM25 over their names, descriptions and parameters.

use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

use icu_segmenter::options::WordBreakInvariantOptions;
use icu_segmenter::{WordSegmenter, WordSegmenterBorrowed};
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

const K1: f64 = 1.2;
/// How much longer texts count less.
const B: f64 = 0.75;
/// `users` rather means `list_users` than `list_user_groups`.
const SHORT_NAMES: f64 = 0.5;
/// What it is worth when a word only begins like the one that was asked for, and how long that has to be.
const PREFIX: f64 = 0.3;
const MIN_PREFIX: usize = 4;

/// The searchable texts of a tool.
pub struct Texts<'a> {
    pub namespace: &'a str,
    pub name: &'a str,
    pub description: &'a str,
    pub namespace_description: &'a str,
    pub parameters: Vec<&'a str>,
}

impl Texts<'_> {
    /// Each kind of text, with how much it says about the tool.
    fn fields(&self) -> [(f64, Vec<String>); 5] {
        [
            (3.0, words(self.name)),
            (2.0, words(self.namespace)),
            (1.0, words(self.description)),
            (0.4, words(self.namespace_description)),
            (0.3, self.parameters.iter().flat_map(|name| words(name)).collect()),
        ]
    }
}

pub struct Index {
    /// For each word the tools that have it, and how well it describes them.
    postings: BTreeMap<String, Vec<(usize, f32)>>,
    /// How many words there are in the name of each tool.
    names: Vec<usize>,
}

/// Splits at every change from lower to upper case and at everything that is neither letter nor digit.
fn split(text: &str) -> Vec<String> {
    static CAMEL: LazyLock<Regex> = LazyLock::new(|| Regex::new("([a-z0-9])([A-Z])").unwrap());
    static SEGMENTER: LazyLock<WordSegmenterBorrowed<'static>> =
        LazyLock::new(|| WordSegmenter::new_auto(WordBreakInvariantOptions::default()));
    let text: String = CAMEL.replace_all(text, "$1 $2").nfc().collect::<String>().to_lowercase();
    let is_mark = |c: char| unicode_normalization::char::is_combining_mark(c);
    let pieces = |text: &str| -> Vec<String> {
        let pieces = text.split(|c: char| !c.is_alphanumeric() && !is_mark(c));
        pieces.filter(|word| !word.is_empty()).map(str::to_owned).collect()
    };
    if text.is_ascii() {
        return pieces(&text);
    }
    // Some languages have no spaces between words.
    let mut ends = SEGMENTER.segment_str(&text).iter_with_word_type();
    let mut start = ends.next().map_or(0, |(start, _)| start);
    ends.flat_map(|(end, kind)| {
        let word = &text[std::mem::replace(&mut start, end)..end];
        if kind.is_word_like() { pieces(word) } else { vec![] }
    })
    .collect()
}

/// `settings` and `setting` are the same word here.
fn singular(mut word: String) -> String {
    let ends = |endings: &[&str]| endings.iter().any(|ending| word.ends_with(ending));
    let length = word.encode_utf16().count();
    let cut = match () {
        () if length > 4 && ends(&["ies"]) => {
            word.truncate(word.len() - 3);
            word.push('y');
            return word;
        }
        () if length > 4 && ends(&["sses", "shes", "ches", "xes", "zes", "uses"]) => 2,
        () if length > 2 && ends(&["s"]) && !ends(&["ss", "us", "is"]) => 1,
        () => 0,
    };
    word.truncate(word.len() - cut);
    word
}

/// The words of a text. `CronJob` is `cron`, `job` and also `cronjob`.
fn words(text: &str) -> Vec<String> {
    static WHOLE: LazyLock<Regex> = LazyLock::new(|| Regex::new("[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*").unwrap());
    let whole = WHOLE.find_iter(text).map(|word| word.as_str().to_lowercase());
    split(text).into_iter().chain(whole).map(singular).collect()
}

impl Index {
    pub fn new(tools: &[Texts]) -> Self {
        let fields: Vec<_> = tools.iter().map(Texts::fields).collect();
        let mut average = [0.0; 5];
        for (index, average) in average.iter_mut().enumerate() {
            let sum: usize = fields.iter().map(|fields| fields[index].1.len()).sum();
            *average = if sum == 0 { 1.0 } else { sum as f64 / tools.len() as f64 };
        }
        let mut postings: BTreeMap<String, Vec<(usize, f32)>> = BTreeMap::new();
        for (tool, fields) in fields.into_iter().enumerate() {
            let mut weights: HashMap<String, f64> = HashMap::new();
            for ((worth, words), average) in fields.into_iter().zip(average) {
                let weight = worth / (1.0 - B + B * words.len() as f64 / average);
                words.into_iter().for_each(|word| *weights.entry(word).or_default() += weight);
            }
            weights
                .into_iter()
                .for_each(|(word, weight)| postings.entry(word).or_default().push((tool, weight as f32)));
        }
        Self { postings, names: tools.iter().map(|tool| split(tool.name).len()).collect() }
    }

    /// The tools that fit, best first. Of equally good ones the first stays first. `None` if there is nothing to look for.
    pub fn find(&self, query: &str, fits: impl Fn(usize) -> bool) -> Option<Vec<usize>> {
        let words = words(query);
        if words.is_empty() {
            return None;
        }
        let mut scores: BTreeMap<usize, f64> = BTreeMap::new();
        for word in words {
            // Each word counts once, by the best thing it fits.
            let mut best: BTreeMap<usize, f64> = BTreeMap::new();
            let longer = self.postings.range(word.clone()..).take_while(|(known, _)| known.starts_with(&word));
            let has_prefixes = word.encode_utf16().count() >= MIN_PREFIX;
            for (known, tools) in longer.filter(|(known, _)| has_prefixes || **known == word) {
                let factor = if *known == word { 1.0 } else { PREFIX };
                let count = tools.len() as f64;
                let rarity = (1.0 + (self.names.len() as f64 - count + 0.5) / (count + 0.5)).ln();
                for (tool, weight) in tools.iter().filter(|(tool, _)| fits(*tool)) {
                    let weight = f64::from(*weight);
                    let score = factor * rarity * weight * (K1 + 1.0) / (weight + K1);
                    let best = best.entry(*tool).or_default();
                    *best = best.max(score);
                }
            }
            best.into_iter().for_each(|(tool, score)| *scores.entry(tool).or_default() += score);
        }
        let score = |(tool, score): (usize, f64)| (tool, score * (1.0 + SHORT_NAMES / self.names[tool].max(1) as f64));
        let mut found: Vec<_> = scores.into_iter().map(score).collect();
        found.sort_by(|(_, a), (_, b)| b.total_cmp(a));
        Some(found.into_iter().map(|(tool, _)| tool).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_words() {
        assert_eq!(words("listUserGroups"), ["list", "user", "group", "listusergroup"]);
        assert_eq!(words("vms, statuses and entries"), ["vm", "status", "and", "entry"]);
        assert_eq!(words("搜索记录 Café"), ["搜索", "记录", "café"]);
    }

    #[test]
    fn the_best_comes_first() {
        let tool = |name, description| Texts {
            namespace: "x",
            name,
            description,
            namespace_description: "",
            parameters: vec![],
        };
        let index = Index::new(&[tool("list_user_groups", ""), tool("list_users", ""), tool("open", "a terminal")]);
        assert_eq!(index.find("users", |_| true), Some(vec![1, 0]));
        assert_eq!(index.find("term", |_| true), Some(vec![2]));
        assert_eq!(index.find("users", |tool| tool != 1), Some(vec![0]));
        assert_eq!(index.find(" ? ", |_| true), None);
    }
}
