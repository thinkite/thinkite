//! Answers a question on each line, for tests of the phone's code on a computer.

fn main() {
    for question in std::io::stdin().lines() {
        println!("{}", circle_phone::reply(&question.expect("text")));
    }
}
