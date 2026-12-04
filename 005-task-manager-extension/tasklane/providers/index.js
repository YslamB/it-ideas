// Tasklane: provider registry.
//
// Every provider module exports the same interface, so the worker, popup and
// options page never branch on the provider name:
//
//   id, label, icon (inline SVG string), CONCURRENCY
//   normalizeCredentials(input)                 → credentials, or throws BAD_INPUT
//   origins(creds)                              → optional host permissions to request
//   fetchAccount(creds)                         → { id, login, name, avatarUrl, … }
//   matchesInput(input)                         → true if a pasted link belongs to it
//   parseSourceUrl(input)                       → source descriptor, or throws BAD_INPUT
//   sourceUrl(config), describeSource(config)   → link and one line for the settings page
//   sourceSettings(config)                      → saved settings that change what loads
//   fetchSource(creds, config)                  → { meta, settings, rateLimit }
//   fetchMyTasks(creds, source, account)        → { tasks, hiddenCount, truncated, rateLimit }
//   getMoveTargets(creds, task, source)         → [{ optionId, name, reachable, reason? }]
//   moveTask(creds, task, target, source)       → { status, updatedAt }
//   classifyError(response, body)               → TasklaneError

import * as github from './github.js';
import * as jira from './jira.js';
import * as notion from './notion.js';

export const PROVIDERS = Object.freeze({ github, jira, notion });
export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

/** The provider module for an id, or null. */
export function getProvider(id) {
  return Object.hasOwn(PROVIDERS, id) ? PROVIDERS[id] : null;
}

/** Which provider a pasted link belongs to, or null if none recognizes it. */
export function detectProvider(input) {
  return PROVIDER_IDS.find((id) => PROVIDERS[id].matchesInput(input)) ?? null;
}
