/** `Intl.PluralRules` for the languages the app comes in (language.ts), as far
 *  as Lingui needs it: Chinese has one form, English a second one for 1. */
export class PluralRules {
  private readonly isEnglish: boolean;
  constructor(locales: string | readonly string[]) {
    this.isEnglish = [locales].flat()[0]?.startsWith("en") ?? true;
  }
  select(n: number): Intl.LDMLPluralRule {
    return this.isEnglish && n === 1 ? "one" : "other";
  }
}
