/** The Rust part of modules/circle, whose sources are elsewhere. */
module.exports = {
  extraSources: [
    { type: "dir", filePath: "../server/circle", reasons: ["circle"] },
  ],
};
