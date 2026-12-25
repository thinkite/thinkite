// Draws assets/images/computers: every kind of computer in every color, and
// in the gray of one that cannot be reached.
// Run with `node scripts/computer-icons.mjs` after changing either (sharp is
// installed for the website).
//
// One file per pair, not one per kind tinted in place: a menu draws a
// tintable image in the text's color.
import { mkdir, rm } from "node:fs/promises";
import sharp from "sharp";

const OUT = new URL("../assets/images/computers/", import.meta.url);

// Lucide's laptop, monitor, hard-drive, pc-case and server (ISC license).
const KINDS = {
  laptop:
    '<path d="M18 5a2 2 0 0 1 2 2v8.526a2 2 0 0 0 .212.897l1.068 2.127a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45l1.068-2.127A2 2 0 0 0 4 15.526V7a2 2 0 0 1 2-2z"/><path d="M20.054 15.987H3.946"/>',
  "all-in-one":
    '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>',
  mini: '<path d="M10 16h.01M21.946 12.013H2.054M6 16h.01"/><path d="M2.212 11.577a2 2 0 0 0-.212.896V18a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-5.527a2 2 0 0 0-.212-.896L18.55 5.11A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  desktop:
    '<rect width="14" height="20" x="5" y="2" rx="2"/><path d="M15 14h.01M9 6h6M9 10h6"/>',
  server:
    '<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01M6 18h.01"/>',
};

// Readable on white and on black. None is a color that already says
// something in the app: blue acts; green, gray and red are a connection's
// state.
const COLORS = {
  purple: "#AF52DE",
  teal: "#12A5B8",
  orange: "#F08A00",
  pink: "#EC4899",
  brown: "#A2785A",
  indigo: "#6E6CF0",
};
const OFFLINE = { offline: "#AEAEB2" };

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
for (const [kind, shape] of Object.entries(KINDS)) {
  for (const [name, color] of Object.entries({
    ...COLORS,
    ...OFFLINE,
  })) {
    // A little air around Lucide's 24 px box: a menu scales the whole image
    // to its icon size, where SF Symbols have some too.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="84" height="84" viewBox="-2 -2 28 28" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`;
    await sharp(Buffer.from(svg))
      .png({ palette: true })
      .toFile(new URL(`${kind}-${name}.png`, OUT).pathname);
  }
}
