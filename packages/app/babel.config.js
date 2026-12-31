module.exports = (api) => {
  api.cache(true);
  return {
    presets: ["babel-preset-expo"],
    // The texts (lingui.config.ts). Before the React Compiler of the preset.
    plugins: ["@lingui/babel-plugin-lingui-macro"],
  };
};
