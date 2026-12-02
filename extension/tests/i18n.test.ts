// Unit tests for the extension's own languages: every language (all of LOCALES, so a new one is checked too) has
// every text, with the same {placeholders} and markup as English; the code only names texts that exist; each part of
// the extension only needs its own groups; only English is built into the code. Run: test.bat
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { getLocale, LOCALES, localeFor, resolveLocale, setTexts, t, textDirection, tp, useStoredTexts } from "../src/i18n/index.ts";
import { MANIFEST_TEXTS } from "../src/i18n/manifest.ts";
import { LOCALE_NAMES } from "../src/i18n/settings.ts"; // also registers the popup's and the settings page's English texts

const GROUPS = ["page", "popup", "settings"] as const;
type Group = (typeof GROUPS)[number];
/** Every language's texts per group, read from the files. */
const TEXTS = {} as Record<Group, Record<string, Record<string, string>>>;
for (const group of GROUPS) {
  TEXTS[group] = {};
  for (const locale of LOCALES) TEXTS[group][locale] = (await import(`../src/i18n/${group}/${locale}.ts`))[group];
}
const en = (group: Group) => TEXTS[group].en;

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const markup = (s: string) => [...s.matchAll(/<\/?(strong|b|code)>/g)].map((m) => m[0]).sort();
const fill = (s: string, n: number) => s.replace("{n}", String(n));

/**
 * The counted forms a language's plural rules use beyond English's one and other (Russian: few, many), for the counts
 * the extension shows (0 to 1000; French's "many" is only for millions, which fall back to key_other).
 */
function extraForms(locale: string): string[] {
  const rules = new Intl.PluralRules(locale);
  const used = new Set(Array.from({ length: 1001 }, (_, n) => rules.select(n)));
  return [...used].filter((f) => f !== "one" && f !== "other").sort();
}

/** The texts a language must have: English's, plus each counted text's extra forms (with key_other's placeholders). */
function expected(group: Group, locale: string): Record<string, string> {
  const out = { ...en(group) };
  for (const key of Object.keys(en(group)).filter((k) => k.endsWith("_one"))) {
    for (const form of extraForms(locale)) out[`${key.slice(0, -4)}_${form}`] = en(group)[`${key.slice(0, -4)}_other`];
  }
  return out;
}

test("every language has exactly the English texts (and its counted forms), with the same placeholders and markup", () => {
  for (const group of GROUPS) {
    for (const locale of LOCALES) {
      const dict = TEXTS[group][locale];
      const want = expected(group, locale);
      assert.deepEqual(Object.keys(dict).sort(), Object.keys(want).sort(), `${group}/${locale}: keys`);
      for (const [key, text] of Object.entries(want)) {
        assert.ok(dict[key].trim(), `${group}/${locale}: ${key} is empty`);
        assert.deepEqual(placeholders(dict[key]), placeholders(text), `${group}/${locale}: ${key} placeholders`);
        assert.deepEqual(markup(dict[key]), markup(text), `${group}/${locale}: ${key} markup`);
      }
    }
  }
});

test("every language has its own name and its browser texts", () => {
  for (const locale of LOCALES) {
    assert.ok(LOCALE_NAMES[locale]?.trim(), locale);
    assert.deepEqual(Object.keys(MANIFEST_TEXTS[locale]).sort(), Object.keys(MANIFEST_TEXTS.en).sort(), locale);
    for (const text of Object.values(MANIFEST_TEXTS[locale])) assert.ok(text.trim() && text.length <= 132, `${locale}: ${text}`);
  }
  const manifest = readFileSync(join("manifests", "base.json"), "utf8");
  for (const name of manifest.matchAll(/__MSG_(\w+)__/g)) assert.ok(name[1] in MANIFEST_TEXTS.en, name[1]);
});

test("no two groups share a text name", () => {
  const seen = new Map<string, Group>();
  for (const group of GROUPS) {
    for (const key of Object.keys(en(group))) {
      assert.ok(!seen.has(key), `${key} is in ${seen.get(key)} and ${group}`);
      seen.set(key, group);
    }
  }
});

test("counted texts come in pairs", () => {
  for (const group of GROUPS) {
    for (const key of Object.keys(en(group))) {
      if (key.endsWith("_one")) assert.ok(`${key.slice(0, -4)}_other` in en(group), key);
      if (key.endsWith("_other")) assert.ok(`${key.slice(0, -6)}_one` in en(group), key);
    }
  }
});

/** The source files under a folder. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : /\.(ts|html)$/.test(name) ? [path] : [];
  });
}

const ALL_EN = Object.assign({}, ...GROUPS.map(en)) as Record<string, string>;
const PREFIXES = new Set(Object.keys(ALL_EN).map((k) => k.split(".")[0]));
/** The text names a file mentions: quoted "prefix.name" strings (and data-i18n attributes). */
function namesIn(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/["'`]([a-zA-Z]+)\.([A-Za-z_]+)["'`]/g)]
    .filter((m) => PREFIXES.has(m[1]) && !/^(png|jpe?g|webp|json|txt|js|ts|html|css|toml|db|bat|sh)$/.test(m[2]))
    .map((m) => `${m[1]}.${m[2]}`);
}
const known = (key: string, ...groups: Group[]) =>
  groups.some((g) => key in en(g) || (`${key}_one` in en(g) && `${key}_other` in en(g)));

test("the code names only texts that exist", () => {
  for (const file of sources("src").filter((f) => !f.includes(join("src", "i18n")))) {
    for (const key of namesIn(file)) assert.ok(known(key, ...GROUPS), `${file}: ${key}`);
  }
});

test("each part names only the groups it carries", () => {
  // the page script, the background and the shared code: the page texts
  for (const dir of ["content", "background", "shared"]) {
    for (const file of sources(join("src", dir))) {
      for (const key of namesIn(file)) assert.ok(known(key, "page"), `${file}: ${key} is not a page text`);
    }
  }
  // the popup: the page and popup texts (the settings page's own aren't in it)
  for (const file of sources(join("src", "popup"))) {
    for (const key of namesIn(file)) assert.ok(known(key, "page", "popup"), `${file}: ${key} is a settings-page text`);
  }
});

test("a browser language picks the interface language", () => {
  assert.equal(localeFor("zh-CN"), "zh-CN");
  assert.equal(localeFor("zh"), "zh-CN");
  assert.equal(localeFor("zh-SG"), "zh-CN");
  assert.equal(localeFor("zh-TW"), "zh-TW");
  assert.equal(localeFor("zh-HK"), "zh-TW");
  assert.equal(localeFor("zh-Hant-HK"), "zh-TW");
  assert.equal(localeFor("zh_TW"), "zh-TW");
  assert.equal(localeFor("ja-JP"), "ja");
  assert.equal(localeFor("ko"), "ko");
  assert.equal(localeFor("en-GB"), "en");
  assert.equal(localeFor("pt-PT"), "pt-BR"); // one Portuguese, Brazilian
  assert.equal(localeFor("pt"), "pt-BR");
  assert.equal(localeFor("es-419"), "es"); // one Spanish
  assert.equal(localeFor("es-ES"), "es");
  assert.equal(localeFor("fr-CA"), "fr");
  assert.equal(localeFor("fil"), "fil");
  assert.equal(localeFor("tl"), "fil"); // Firefox's Tagalog
  assert.equal(localeFor("ar-EG"), "ar");
  assert.equal(localeFor("uk-UA"), "uk");
  assert.equal(localeFor("nl-NL"), "en"); // not one of ours: English
  assert.equal(localeFor(""), "en");
  assert.equal(resolveLocale("ko", "ja"), "ko"); // the setting wins
  assert.equal(resolveLocale("auto", "ja"), "ja");
  assert.equal(resolveLocale("xx", "zh-TW"), "zh-TW"); // anything unknown: the browser's
});

test("texts fill their placeholders, count, and fall back to English", () => {
  try {
    setTexts("en");
    assert.equal(t("badge.inQueue", { n: 3 }), "#3 in queue");
    assert.equal(tp("badge.notes", 1), "✓ 1 note");
    assert.equal(tp("badge.notes", 2), "✓ 2 notes");
    assert.equal(t("opt.title"), "Manga Notes settings"); // a settings text: English registered by settings.ts
    // as stored by the background: the chosen language's groups
    useStoredTexts({ locale: "ja", version: "x", texts: TEXTS.page.ja }, { locale: "ja", version: "x", texts: { "opt.title": TEXTS.settings.ja["opt.title"] } });
    assert.equal(getLocale(), "ja");
    assert.equal(tp("badge.notes", 2), "✓ ノート 2 件");
    assert.equal(t("opt.title"), "Manga Notes の設定");
    assert.equal(t("opt.refresh"), "Refresh"); // a text the stored copy lacks: English, never blank
    assert.equal(t("nope.missing" as never), "nope.missing"); // an unknown name shows as itself
    assert.equal(textDirection(), "ltr");
    // the language's own plural rules pick the form
    useStoredTexts({ locale: "ru", version: "x", texts: TEXTS.page.ru });
    for (const n of [1, 3, 5, 21, 1.5]) assert.equal(tp("badge.notes", n), fill(TEXTS.page.ru[`badge.notes_${new Intl.PluralRules("ru").select(n)}`], n));
    useStoredTexts({ locale: "ar", version: "x", texts: TEXTS.page.ar });
    assert.equal(textDirection(), "rtl");
    const plain = (s: string) => s.replace(/[⁨⁩]/g, "");
    for (const n of [0, 1, 2, 3, 11, 100]) assert.equal(plain(tp("badge.notes", n)), fill(TEXTS.page.ar[`badge.notes_${new Intl.PluralRules("ar").select(n)}`], n));
    assert.equal(plain(tp("badge.notes", 2)), "✓ 2 ملاحظتان"); // Arabic's dual: a form English doesn't have
    assert.equal(plain(tp("badge.notes", 3)), "✓ 3 ملاحظات"); // and its few
    // right to left: a filled-in value keeps its own direction (an English error inside an Arabic sentence)
    assert.equal(t("job.unexpected", { error: "Failed?" }), "خطأ غير متوقع: ⁨Failed?⁩");
    // a form the stored texts lack: key_other
    useStoredTexts({ locale: "ru", version: "x", texts: { "badge.notes_other": "{n} x" } });
    assert.equal(tp("badge.notes", 5), "5 x");
    setTexts("en");
    assert.equal(textDirection(), "ltr");
    for (const junk of [undefined, null, "ja", { locale: "xx", texts: {} }, { locale: "ja" }]) {
      useStoredTexts(junk);
      assert.equal(getLocale(), "en", JSON.stringify(junk)); // unusable stored texts: English
    }
  } finally {
    setTexts("en");
  }
});

test("only English is built into the code: other languages are data files the background reads when chosen", () => {
  const textFile = /[\\/]i18n[\\/](page|popup|settings)[\\/]/;
  for (const file of sources("src").filter((f) => !textFile.test(f) && !f.endsWith("manifest.ts"))) {
    const text = readFileSync(file, "utf8");
    assert.ok(!/i18n\/(page|popup|settings|ui)\/(?!en\.ts)[\w-]+\.ts/.test(text), `${file} imports a non-English language`);
  }
  // the built package, if there is one: a data file per language with every group, and no translation in the code
  for (const browser of ["firefox", "chrome"]) {
    const dist = join("dist", browser);
    if (!existsSync(join(dist, "manifest.json"))) continue;
    for (const locale of LOCALES.filter((l) => l !== "en")) {
      const file = JSON.parse(readFileSync(join(dist, "texts", `${locale}.json`), "utf8"));
      assert.deepEqual(Object.keys(file).sort(), [...GROUPS].sort(), `${browser}/${locale}`);
    }
    const sample = TEXTS.page.ja["menu.translate"]; // a Japanese text: built into no script
    for (const script of ["content.js", "background.js", "popup.js", "options.js"]) {
      assert.ok(!readFileSync(join(dist, script), "utf8").includes(sample), `${browser}/${script} carries a translation`);
    }
  }
});
