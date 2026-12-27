//! What a terminal shows. We follow its output, so that whoever comes later can get the whole picture.

use std::num::NonZeroU16;

use vt100::{Callbacks, Parser};

use super::Size;

/// How many lines above the screen are kept.
const HISTORY: usize = 1000;
/// Forgets everything that a terminal has shown.
const RESET: &str = "\x1bc";

pub struct Screen(Parser<Questions>);

/// What programs asked the terminal, such as what it can do or where the cursor is. They wait for the answer.
#[derive(Default)]
struct Questions(Vec<u8>);

impl Callbacks for Questions {
    fn unhandled_csi(
        &mut self,
        screen: &mut vt100::Screen,
        mark: Option<u8>,
        _: Option<u8>,
        fields: &[&[u16]],
        kind: char,
    ) {
        let first = fields.first().and_then(|field| field.first()).copied().unwrap_or_default();
        // The same answers as xterm.js gives.
        let answer = match (mark, kind, first) {
            (None, 'c', 0) => "\x1b[?1;2c".to_owned(),
            (Some(b'>'), 'c', 0) => "\x1b[>0;276;0c".to_owned(),
            (None, 'n', 5) => "\x1b[0n".to_owned(),
            (None, 'n', 6) => {
                let (row, column) = screen.cursor_position();
                format!("\x1b[{};{}R", row + 1, column + 1)
            }
            _ => return,
        };
        self.0.extend(answer.into_bytes());
    }
}

impl Screen {
    pub fn new(size: Size) -> Self {
        let (rows, columns) = sides(size);
        Self(Parser::new_with_callbacks(rows, columns, HISTORY, Questions::default()))
    }

    /// Returns the answers to what the program asked.
    pub fn show(&mut self, output: &[u8]) -> Vec<u8> {
        self.0.process(output);
        std::mem::take(&mut self.0.callbacks_mut().0)
    }

    pub fn resize(&mut self, size: Size) {
        let (rows, columns) = sides(size);
        self.0.set_size(rows, columns);
    }

    /// Whether a program such as an editor has the whole screen for itself. What is behind it cannot be drawn then.
    pub fn is_covered(&self) -> bool {
        self.0.screen().alternate_screen()
    }

    /// Output that makes any terminal of the same size show the same, with the lines above.
    pub fn picture(&mut self) -> String {
        let covered = self.is_covered();
        let screen = self.0.screen_mut();
        let (rows, columns) = screen.size();
        let mut picture = RESET.to_owned();
        let above = if covered { 0 } else { screen.scrollback_len() };
        let mut left = above;
        let mut ends = true;
        while left > 0 {
            screen.set_scrollback(left);
            let some = left.min(rows.get().into());
            for (row, line) in (0..).zip(screen.rows_formatted(0, columns.get())).take(some) {
                picture.push_str(&line);
                picture.push_str("\x1b[0m");
                ends = !screen.row_wrapped(row);
                if ends {
                    picture.push_str("\r\n");
                }
            }
            left -= some;
        }
        screen.set_scrollback(0);
        if above > 0 {
            // Pushes them out of the screen.
            picture.push_str(&"\r\n".repeat(usize::from(rows.get()) - usize::from(ends)));
        }
        if covered {
            picture.push_str("\x1b[?1049h");
        }
        picture + &screen.state_formatted()
    }
}

fn sides(size: Size) -> (NonZeroU16, NonZeroU16) {
    let side = |length| NonZeroU16::new(length).unwrap_or(NonZeroU16::MIN);
    (side(size.rows), side(size.cols))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIZE: Size = Size { cols: 20, rows: 5 };

    fn lines(screen: &mut Screen) -> Vec<String> {
        let screen = screen.0.screen_mut();
        let above = (1..=screen.scrollback_len()).rev().map(|up| {
            screen.set_scrollback(up);
            screen.rows(0, SIZE.cols).next().unwrap()
        });
        let mut lines: Vec<_> = above.collect();
        screen.set_scrollback(0);
        lines.extend(screen.rows(0, SIZE.cols));
        lines
    }

    #[test]
    fn a_picture_shows_the_same() {
        let many: String = (0..1200).map(|i| format!("\x1b[3{}mline {i}\x1b[0m\r\n", i % 8)).collect();
        let long = format!("{}\r\n你好，终端 🙂\r\nhalf", "0123456789".repeat(13));
        for output in
            ["", "one\r\ntwo", &many, &long, "behind\r\n\x1b[?1049h\x1b[2;3Hin front", "\x1b[31mred\x1b[?2004h"]
        {
            let (mut first, mut second) = (Screen::new(SIZE), Screen::new(SIZE));
            first.show(output.as_bytes());
            // Whatever was there before is gone.
            second.show(b"\x1b[?1049hrubbish\r\n\r\n\r\n\r\n\r\n\r\n");
            second.show(first.picture().as_bytes());
            assert_eq!(lines(&mut first), lines(&mut second), "{output:.40}");
            assert_eq!(first.0.screen().state_formatted(), second.0.screen().state_formatted());
            assert_eq!(first.is_covered(), second.is_covered());
        }
    }

    #[test]
    fn questions_get_answers() {
        let mut screen = Screen::new(SIZE);
        assert_eq!(screen.show(b"ab\x1b[c\x1b[6n"), b"\x1b[?1;2c\x1b[1;3R");
        assert_eq!(screen.show(b"\x1b[5n\x1b[>c\x1b[>q\x1b[1c"), b"\x1b[0n\x1b[>0;276;0c");
        assert!(screen.show(b"cd").is_empty());
    }
}
