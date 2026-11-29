# Prompt add-ons

An add-on is a plain-text file of extra instructions for the translator. A preset names its add-ons (options →
Presets → Edit → Add-ons) and each one is inserted into the prompt, in that order, after the translation rules.
`{source_language}` and `{target_language}` in an add-on are filled in like in the prompt itself.

- `prompts/addons/<name>.txt`: add-ons that ship with Manga Notes.
- `prompts/local/<name>.txt`: your own add-ons. This folder is git-ignored, and a file there wins over an add-on
  of the same name here. Your own prompt versions (`translate_system_<version>.txt`) can live there too.

Names use letters, digits, `-` and `_` only.
