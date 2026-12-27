//! Scripts that the model writes to use many tools at once. They run in an engine of their own that reaches nothing but
//! what it is given here: the tools, a search over them, `fetch`, and `image` to show the model a picture.

mod blocks;
pub mod book;
mod catalog;
pub mod fetch;
pub mod report;
pub mod signature;
mod value;
mod words;

use std::sync::Arc;

use blocks::Blocks;
use catalog::Catalog;
use psychoscript::{
    Call, CompileOptions, Compiled, DiagnosticKind, Failure, HostFunction, HostString, HostValue, Limits, Namespace,
    Program, ProgramOptions, Runtime, Translate, TranslateFunctions, TranslatePromises,
};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};

use crate::run::Turn;
use crate::tool::Definition;
use crate::tool::mcp::Scripted;
use book::{Book, Status};

const MAX_SOURCE: usize = 4 * 1024 * 1024;
const MAX_NESTING: usize = 256;

/// What a script gets back from the outside, or what is thrown at it.
pub type Reply = Result<HostValue, HostValue>;

/// Whom a script calls.
pub enum Callee {
    /// One of the tools that are only there for scripts.
    Scripted(Scripted),
    /// A tool that the model may also call by itself.
    Own(String),
    Fetch(fetch::Request),
}

/// A call that waits to be made.
pub struct Wanted {
    pub callee: Callee,
    pub input: Value,
    pub row: usize,
    pub reply: oneshot::Sender<Reply>,
}

/// Everything a script reaches.
pub struct World {
    catalog: Catalog,
    /// Tools the script may call although they are not in the catalog, by the names it may use.
    others: Vec<(String, Other)>,
    book: Arc<Book>,
    calls: mpsc::UnboundedSender<Wanted>,
}

#[derive(Clone)]
enum Other {
    Own,
    Direct(Scripted),
}

impl World {
    /// `offered` are the tools that the model was told about.
    pub fn new(
        turn: &Turn,
        offered: &[Definition],
        book: Arc<Book>,
        calls: mpsc::UnboundedSender<Wanted>,
    ) -> Arc<Self> {
        let is_offered = |name: &str| offered.iter().any(|tool| tool.name == name);
        let direct: Vec<_> =
            turn.offered.iter().filter(|tool| tool.direct && is_offered(&tool.name())).cloned().collect();
        let own =
            offered.iter().filter(|tool| tool.name != "execute" && !direct.iter().any(|it| it.name() == tool.name));
        let own = own.map(|tool| (tool.name.clone(), Other::Own));
        let servers = direct.iter().flat_map(|tool| {
            let other = Other::Direct(Scripted::Offered(tool.clone()));
            [(tool.name(), other.clone()), (format!("{}.{}", tool.namespace(), tool.short_name()), other)]
        });
        let others = own.chain(servers).collect();
        Arc::new(Self { catalog: Catalog::new(turn), others, book, calls })
    }

    fn callee(&self, path: &[&str]) -> Option<Callee> {
        if let Some(tool) = self.catalog.find(path) {
            return Some(Callee::Scripted(tool.clone()));
        }
        let name = path.join(".");
        let (_, other) = self.others.iter().find(|(known, _)| *known == name)?;
        Some(match other {
            Other::Own => Callee::Own(name),
            Other::Direct(tool) => Callee::Scripted(tool.clone()),
        })
    }

    /// Puts a call down and waits for its result.
    fn call(&self, name: &str, callee: Callee, input: Value) -> impl Future<Output = Reply> + Send + use<> {
        let row = self.book.begin(name, &input);
        let (reply, answer) = oneshot::channel();
        // Nobody listens any more when the script is over.
        let _ = self.calls.send(Wanted { callee, input, row, reply });
        async move { answer.await.unwrap_or(Err(HostValue::Interrupt)) }
    }

    fn search(&self, arguments: &[HostValue]) -> Reply {
        let mut input = value::input("search", arguments)?;
        if input.is_string() {
            input = json!({"query": input});
        }
        let found = self.catalog.search(&input)?;
        let row = self.book.begin("search", &catalog::known(input));
        self.book.end(row, Status::Completed);
        Ok(HostValue::from_json(&found))
    }

    /// The function that a script finds at `path`. There always is one, but it may only say that there is none.
    fn function(self: &Arc<Self>, path: &[&str]) -> HostFunction {
        let world = self.clone();
        let path: Vec<_> = path.iter().map(|&step| step.to_owned()).collect();
        HostFunction::new_async(move |arguments, _| {
            let path: Vec<_> = path.iter().map(String::as_str).collect();
            let name = path.join(".");
            let called = match world.callee(&path) {
                Some(callee) => value::input(&name, &arguments).map(|input| world.call(&name, callee, input)),
                None if name == "search" => {
                    let found = world.search(&arguments);
                    return futures_util::future::Either::Left(std::future::ready(found));
                }
                None => Err(world.catalog.miss(&path)),
            };
            let waiting = async move {
                match called {
                    Ok(called) => called.await,
                    Err(failure) => Err(failure.into()),
                }
            };
            futures_util::future::Either::Right(waiting)
        })
    }

    fn globals(self: &Arc<Self>) -> [(&'static str, HostValue); 4] {
        let (lister, resolver, searcher, fetcher) = (self.clone(), self.clone(), self.clone(), self.clone());
        let book = self.book.clone();
        let keys = move |path: &[HostString]| {
            let path = steps(path);
            let keys = lister.catalog.keys(&path.iter().map(String::as_str).collect::<Vec<_>>())?;
            Ok(keys.into_iter().map(HostString::from).collect())
        };
        let resolve =
            move |path: &[HostString]| resolver.function(&steps(path).iter().map(String::as_str).collect::<Vec<_>>());
        let search = HostFunction::new(move |arguments, _: &Call| searcher.search(&arguments)).thenable();
        let fetch = HostFunction::new_async(move |arguments, _| {
            let request = fetch::Request::new(arguments);
            let input = request.shown();
            fetcher.call("fetch", Callee::Fetch(request), input)
        });
        let image = HostFunction::new(move |arguments, _: &Call| -> Reply {
            for what in arguments.iter().map(value::json).collect::<Result<Vec<_>, _>>()?.into_iter().flatten() {
                book.want(&what).map_err(value::type_error)?;
            }
            if arguments.is_empty() {
                book.want(&Value::Null).map_err(value::type_error)?
            }
            Ok(HostValue::Undefined)
        });
        [
            ("tools", Namespace::new(keys, resolve).into()),
            ("search", search.into()),
            ("fetch", fetch.takes_functions().into()),
            ("image", image.into()),
        ]
    }
}

/// Dots in a name are the same as steps of a path.
fn steps(path: &[HostString]) -> Vec<String> {
    let steps = path.iter().map(|step| step.to_string_lossy().split('.').map(str::to_owned).collect::<Vec<_>>());
    steps.flatten().collect()
}

pub struct Script {
    compiled: Compiled,
    blocks: Blocks,
}

fn runtime() -> Runtime {
    let limits = Limits { max_value_depth: Some(MAX_NESTING), max_source_bytes: Some(MAX_SOURCE), ..Limits::default() };
    let translate = Translate { functions: TranslateFunctions::Drop, promises: TranslatePromises::Await };
    Runtime::make().limits(limits).translate(translate)
}

impl Script {
    /// Reads the code, or tells what is wrong with it.
    pub fn read(code: &str) -> Result<Self, String> {
        let blocks = Blocks::read(code)?;
        let compiled = runtime().compile_with(&blocks.code, &CompileOptions::new().typescript(true));
        match compiled {
            Ok(compiled) => Ok(Self { compiled, blocks }),
            Err(problem) if problem.kind == DiagnosticKind::ParseError => Err(blocks.explain(problem.message_lossy())),
            Err(problem) => Err(problem.message_lossy()),
        }
    }

    pub fn start(self, session: &str, world: Arc<World>) -> Program {
        let mut bindings = Map::from_iter([("sessionID".to_owned(), session.into())]);
        if !self.blocks.texts.is_empty() {
            let texts = self.blocks.texts.into_iter().map(|(name, text)| (name, Value::from(text)));
            bindings.insert("inputs".to_owned(), texts.collect());
        }
        let options = ProgramOptions::new().typescript(true).bindings(bindings);
        runtime().globals(move |_| world.globals()).program(&self.compiled, &options)
    }
}

/// What a tool throws at a script.
pub fn thrown(message: String) -> HostValue {
    Failure::new("ToolFailure", message).into()
}
