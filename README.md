# DSH Codex Usage

A native dsh-go plugin that displays the remaining ChatGPT Codex **5-hour** and **weekly** usage above the composer.

## Features

- The quota strip is shown only while the selected provider is `openai-codex`.
- Shows remaining percentages for the 5-hour and weekly windows.
- Tap the strip to open the detail panel with reset times and a manual refresh action.
- Choose **Compact** or **Full** in the detail panel. The choice is saved locally per installation; `preferences.json` is intentionally excluded from Git.
- Usage is refreshed every minute while the Codex provider is selected.
- Reads the existing DSH `llm-pi-ai/openai-codex` credential; it does not ask for or store a separate token.

## Install

Install from the public GitHub repository:

```sh
dsh plugin --profile web add anypasss/dsh-codex-usage
```

Or clone it and install the local directory:

```sh
git clone https://github.com/anypasss/dsh-codex-usage.git
dsh plugin --profile web add ./dsh-codex-usage
```

The dsh-go app must be version 1.3.0 or newer, and the DSH engine must be in the 0.2.x line. Sign in to ChatGPT Codex through DSH first. After installing or updating plugin code, restart the local engine from **Settings → Local Engine**.

## Notes

The quota data comes from ChatGPT's `/backend-api/wham/usage` endpoint, which is not a documented stable public API. OpenAI may change its response format or quota windows. The plugin reports only windows returned by the account and does not estimate missing quotas.

The `preferences.json` file contains only the selected display mode (`compact` or `full`) and is stored locally beside the plugin.
