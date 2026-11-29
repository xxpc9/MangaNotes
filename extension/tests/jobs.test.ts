// A job whose image element was replaced: which element its progress and result go to.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replacementIndex, type Candidate } from "../src/content/jobs.ts";

const URL = "https://example.com/page-3.jpg";
const el = (shows: string, connected = true, busy = false): Candidate => ({ shows, connected, busy });

test("a replaced image: the element that now shows the same picture takes over the job", () => {
  assert.equal(replacementIndex(URL, [el("https://example.com/page-2.jpg"), el(URL), el(URL)]), 1); // the first one
});

test("no element for another picture, a detached one, or one with a job of its own", () => {
  assert.equal(replacementIndex(URL, [el("https://example.com/page-2.jpg")]), -1);
  assert.equal(replacementIndex(URL, [el(URL, false)]), -1);
  assert.equal(replacementIndex(URL, [el(URL, true, true)]), -1);
  assert.equal(replacementIndex(URL, [el(URL, true, true), el(URL)]), 1);
  assert.equal(replacementIndex(URL, []), -1);
  assert.equal(replacementIndex("", [el("")]), -1); // a job without a known picture never moves
});
