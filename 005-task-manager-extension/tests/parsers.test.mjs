import { test } from 'node:test';
import assert from 'node:assert/strict';

import * as github from '../tasklane/providers/github.js';
import * as jira from '../tasklane/providers/jira.js';
import * as notion from '../tasklane/providers/notion.js';
import { detectProvider } from '../tasklane/providers/index.js';

const badInput = (re) => (err) => err.kind === 'badInput' && re.test(err.message);

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

test('github: org, user and view links, with query strings, slashes and no scheme', () => {
  assert.deepEqual(github.parseSourceUrl('https://github.com/orgs/Acme/projects/5'), {
    provider: 'github',
    key: 'github:orgs/acme/5',
    ownerType: 'orgs',
    owner: 'Acme',
    number: 5,
    view: null,
  });
  assert.equal(github.parseSourceUrl('  github.com/users/octocat/projects/2/views/3/?filterQuery=x  ').view, 3);
  assert.equal(github.parseSourceUrl('https://www.github.com/orgs/acme/projects/5/').key, 'github:orgs/acme/5');
});

test('github: wrong host, repository projects and sub-pages are rejected with a reason', () => {
  assert.throws(() => github.parseSourceUrl('https://gitlab.com/orgs/acme/projects/5'), badInput(/Only github\.com/));
  assert.throws(() => github.parseSourceUrl('https://github.com/acme/web/projects/1'), badInput(/repository projects page/));
  assert.throws(() => github.parseSourceUrl('https://github.com/orgs/acme/projects/5/settings'), badInput(/Unexpected/));
  assert.throws(() => github.parseSourceUrl('https://github.com/orgs/acme/projects'), badInput(/projects list/));
  assert.throws(() => github.parseSourceUrl(''), badInput(/Paste a project link/));
});

// ---------------------------------------------------------------------------
// Jira
// ---------------------------------------------------------------------------

test('jira: board links in every variant', () => {
  const expected = {
    provider: 'jira',
    key: 'jira:acme.atlassian.net/board/12',
    site: 'https://acme.atlassian.net',
    projectKey: 'WEB',
    boardId: 12,
    mode: 'board',
  };
  for (const url of [
    'https://acme.atlassian.net/jira/software/projects/WEB/boards/12',
    'https://acme.atlassian.net/jira/software/c/projects/WEB/boards/12?selectedIssue=WEB-1',
    'https://ACME.atlassian.net/jira/software/projects/web/boards/12/',
    'acme.atlassian.net/jira/software/projects/WEB/boards/12/backlog',
    'https://acme.atlassian.net/secure/RapidBoard.jspa?rapidView=12&projectKey=WEB',
  ]) {
    assert.deepEqual(jira.parseSourceUrl(url), expected, url);
  }
});

test('jira: project links', () => {
  const expected = { provider: 'jira', key: 'jira:acme.atlassian.net/project/WEB', site: 'https://acme.atlassian.net', projectKey: 'WEB', boardId: null, mode: 'project' };
  assert.deepEqual(jira.parseSourceUrl('https://acme.atlassian.net/browse/WEB'), expected);
  assert.deepEqual(jira.parseSourceUrl('https://acme.atlassian.net/browse/WEB/'), expected);
  assert.deepEqual(jira.parseSourceUrl('https://acme.atlassian.net/jira/software/projects/WEB/list?jql=x'), expected);
  assert.deepEqual(jira.parseSourceUrl('https://acme.atlassian.net/jira/core/projects/WEB/board'), expected);
});

test('jira: wrong host, issue links and unknown paths are rejected with a reason', () => {
  assert.throws(() => jira.parseSourceUrl('https://jira.acme.com/browse/WEB'), badInput(/Only Jira Cloud/));
  assert.throws(() => jira.parseSourceUrl('https://acme.atlassian.net/browse/WEB-123'), badInput(/one issue/));
  assert.throws(() => jira.parseSourceUrl('https://acme.atlassian.net/wiki/spaces/ENG'), badInput(/Expected a Jira board or project/));
  assert.throws(() => jira.parseSourceUrl('https://acme.atlassian.net/browse/1WEB'), badInput(/not a Jira project key/));
});

test('jira: site normalization for the credentials form', () => {
  assert.equal(jira.normalizeSite('acme'), 'https://acme.atlassian.net');
  assert.equal(jira.normalizeSite('acme.atlassian.net/jira/your-work'), 'https://acme.atlassian.net');
  assert.throws(() => jira.normalizeSite('https://jira.acme.com'), badInput(/Jira Cloud/));
});

// ---------------------------------------------------------------------------
// Notion
// ---------------------------------------------------------------------------

test('notion: database links, notion.site, bare ids and dashed UUIDs', () => {
  const id = '1a2b3c4d-5e6f-4a1b-8c9d-0e1f2a3b4c5d';
  const view = 'ffeeddccbbaa99887766554433221100';
  assert.deepEqual(notion.parseSourceUrl(`https://www.notion.so/acme/Sprint-board-1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d?v=${view}`), {
    provider: 'notion',
    key: 'notion:1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d',
    databaseId: id,
    view,
  });
  assert.equal(notion.parseSourceUrl('notion.so/1A2B3C4D5E6F4A1B8C9D0E1F2A3B4C5D/').databaseId, id);
  assert.equal(notion.parseSourceUrl('https://acme.notion.site/Roadmap-1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d').databaseId, id);
  assert.deepEqual(notion.parseSourceUrl(`https://app.notion.com/p/1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d?v=${view}&source=copy_link`), {
    provider: 'notion',
    key: 'notion:1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d',
    databaseId: id,
    view,
  });
  assert.deepEqual(notion.parseSourceUrl('1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d'), { provider: 'notion', key: 'notion:1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d', databaseId: id, view: null });
  assert.equal(notion.parseSourceUrl(` ${id} `).key, 'notion:1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d');
});

test('notion: wrong host and links without an id are rejected with a reason', () => {
  assert.throws(() => notion.parseSourceUrl('https://notion.example.com/1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d'), badInput(/Only notion\.so/));
  assert.throws(() => notion.parseSourceUrl('https://www.notion.so/acme/Home'), badInput(/no database id/));
  assert.throws(() => notion.parseSourceUrl(''), badInput(/Paste a Notion database link/));
});

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

test('the add-source box detects the provider from the link', () => {
  assert.equal(detectProvider('https://github.com/orgs/acme/projects/5'), 'github');
  assert.equal(detectProvider('acme.atlassian.net/browse/WEB'), 'jira');
  assert.equal(detectProvider('https://www.notion.so/acme/x-1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d'), 'notion');
  assert.equal(detectProvider('1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d'), 'notion');
  assert.equal(detectProvider('https://app.notion.com/p/1a2b3c4d5e6f4a1b8c9d0e1f2a3b4c5d?v=ffeeddccbbaa99887766554433221100'), 'notion');
  assert.equal(detectProvider('https://trello.com/b/abc'), null);
});
