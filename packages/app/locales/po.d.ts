// @lingui/metro-transformer compiles the catalogs.
declare module "*.po" {
  import type { Messages } from "@lingui/core";
  export const messages: Messages;
}
