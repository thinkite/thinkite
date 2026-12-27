//! Turns web pages into something a model can read.

use std::cell::RefCell;

use htmd::HtmlToMarkdown;
use htmd::options::{BulletListMarker, Options};
use html5ever::tendril::StrTendril;
use html5ever::tokenizer::states::RawKind;
use html5ever::tokenizer::{BufferQueue, Tag, TagKind, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts};

/// Nobody sees what is in these.
const HIDDEN: [&str; 9] = ["script", "style", "noscript", "iframe", "object", "embed", "meta", "link", "template"];
/// These have no end, or may leave it out.
const ENDLESS: [&str; 26] = [
    "area", "base", "br", "col", "dd", "dt", "embed", "hr", "img", "input", "li", "link", "meta", "optgroup", "option",
    "p", "param", "source", "tbody", "td", "tfoot", "th", "thead", "tr", "track", "wbr",
];
/// Pages that are nested deeper than this are only read as text. No honest page is, and it takes the parser forever.
const MAX_DEPTH: usize = 500;

pub fn markdown(html: &str) -> String {
    let seen = look(html);
    if seen.deepest > MAX_DEPTH {
        return seen.text.trim().to_owned();
    }
    let options = Options {
        bullet_list_marker: BulletListMarker::Dash,
        ul_bullet_spacing: 1,
        ol_number_spacing: 1,
        ..Options::default()
    };
    let skipped = [&HIDDEN[..], &["title"]].concat();
    let converter = HtmlToMarkdown::builder().skip_tags(skipped).options(options).build();
    converter.convert(html).unwrap_or_else(|_| seen.text.trim().to_owned())
}

/// Everything the page says, without its structure.
pub fn text(html: &str) -> String {
    look(html).text.trim().to_owned()
}

#[derive(Default)]
struct Seen {
    text: String,
    depth: usize,
    deepest: usize,
    /// The hidden element around the current place, and how many of its kind are open.
    hidden: Option<(String, usize)>,
}

/// Goes through the page once, tag by tag.
fn look(html: &str) -> Seen {
    let input = BufferQueue::default();
    input.push_back(StrTendril::from_slice(html));
    let tokenizer = Tokenizer::new(Look(RefCell::default()), TokenizerOpts::default());
    // It would only stop for scripts, and nothing here runs them.
    let _ = tokenizer.feed(&input);
    tokenizer.end();
    tokenizer.sink.0.into_inner()
}

struct Look(RefCell<Seen>);

impl TokenSink for Look {
    type Handle = ();

    fn process_token(&self, token: Token, _: u64) -> TokenSinkResult<()> {
        let seen = &mut *self.0.borrow_mut();
        match token {
            Token::CharacterTokens(text) if seen.hidden.is_none() => seen.text.push_str(&text),
            Token::TagToken(tag) => return seen.tag(&tag),
            _ => {}
        }
        TokenSinkResult::Continue
    }
}

impl Seen {
    fn tag(&mut self, tag: &Tag) -> TokenSinkResult<()> {
        let name = &*tag.name;
        let is_start = tag.kind == TagKind::StartTag;
        if let Some((hidden, open)) = &mut self.hidden {
            if name == hidden {
                *open = if is_start { *open + 1 } else { *open - 1 };
                if *open == 0 {
                    self.hidden = None;
                }
            }
        } else if is_start && HIDDEN.contains(&name) && !ENDLESS.contains(&name) {
            self.hidden = Some((name.to_owned(), 1));
        } else if !ENDLESS.contains(&name) && !tag.self_closing {
            self.depth = if is_start { self.depth + 1 } else { self.depth.saturating_sub(1) };
            self.deepest = self.deepest.max(self.depth);
        }
        // What looks like a tag in these is none.
        match name {
            "script" if is_start => TokenSinkResult::RawData(RawKind::ScriptData),
            "style" | "noscript" | "iframe" if is_start => TokenSinkResult::RawData(RawKind::Rawtext),
            "title" | "textarea" if is_start => TokenSinkResult::RawData(RawKind::Rcdata),
            _ => TokenSinkResult::Continue,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PAGE: &str = "<html><head><title>T</title><style>a{}</style></head><body><h1>Big</h1><p>Some <b>bold</b> \
                        <a href=\"/x\">link</a></p><script>no()</script><ul><li>one</li></ul></body></html>";

    #[test]
    fn a_page() {
        let markdown = markdown(PAGE);
        assert!(markdown.contains("# Big\n\nSome **bold** [link](/x)"), "{markdown}");
        assert!(!markdown.contains("no()"));
        assert_eq!(text("<p>a</p> <script>b</script><p>c &amp; d</p>"), "a c & d");
        assert_eq!(text("<style><b></style><title>x <y</title>z"), "x <yz");
    }

    #[test]
    fn a_page_that_is_nested_too_deep() {
        let deep = "<div>".repeat(1_000_000) + "end";
        assert_eq!(markdown(&deep), "end");
    }
}
