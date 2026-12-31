import { i18n, type MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import {
  nameOf as englishNameOf,
  type IntegrationInfo,
} from "@thinkite/client";

// What the providers are called in the app's language. All but these go by
// one name everywhere.

const NAMES: Readonly<Record<string, MessageDescriptor>> = {
  "moonshotai-cn": msg`Kimi (China)`,
  zhipuai: msg`GLM (Zhipu AI, China)`,
};

export function nameOf(integration: IntegrationInfo): string {
  const name = NAMES[integration.id];
  return name ? i18n._(name) : englishNameOf(integration);
}

/** An address of one's own, in the list of providers. */
export const CUSTOM_NAME = msg`Compatible endpoint`;
