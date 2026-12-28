import ExpoModulesCore

/// `packages/server/circle/phone`, which `build.sh` puts beside this file.
public class CircleModule: Module {
  public func definition() -> ModuleDefinition {
    Name("Circle")

    AsyncFunction("reply") { (question: String) -> String in
      guard let answer = circle_reply(question) else { return "" }
      defer { circle_free(answer) }
      return String(cString: answer)
    }
  }
}
