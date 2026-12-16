// Reads public GitHub data for the profile cards and saves it to profile/data/github.json.
// Needs GITHUB_TOKEN. Without it, prints a message and exits cleanly (render falls back to sample data).
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(await readFile(join(here, 'config.json'), 'utf8'));
const token = process.env.GITHUB_TOKEN;

if (!token) {
  console.log('fetch: GITHUB_TOKEN is not set, skipping. The cards will use sample data.');
  process.exit(0);
}

async function gql(query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'profile-cards',
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) {
    throw new Error(`GitHub GraphQL ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data;
}

const login = config.username;

// 1. Profile, totals, calendar for the last year, repositories with languages.
const main = await gql(
  `query($login: String!) {
    user(login: $login) {
      login
      name
      createdAt
      followers { totalCount }
      pullRequests { totalCount }
      issues { totalCount }
      contributionsCollection {
        contributionYears
        totalCommitContributions
        contributionCalendar {
          totalContributions
          weeks { contributionDays { date contributionCount weekday } }
        }
      }
      repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC, isFork: false,
                   orderBy: { field: UPDATED_AT, direction: DESC }) {
        totalCount
        nodes {
          name
          description
          url
          stargazerCount
          forkCount
          primaryLanguage { name color }
          repositoryTopics(first: 10) { nodes { topic { name } } }
          languages(first: 20, orderBy: { field: SIZE, direction: DESC }) {
            edges { size node { name color } }
          }
        }
      }
    }
  }`,
  { login },
);

const user = main.user;
if (!user) throw new Error(`User ${login} not found`);

// 2. All-time commit count: one contributionsCollection per contribution year.
const years = user.contributionsCollection.contributionYears;
let commits = 0;
for (const year of years) {
  const from = `${year}-01-01T00:00:00Z`;
  const to = `${year}-12-31T23:59:59Z`;
  const d = await gql(
    `query($login: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $login) { contributionsCollection(from: $from, to: $to) { totalCommitContributions } }
    }`,
    { login, from, to },
  );
  commits += d.user.contributionsCollection.totalCommitContributions;
}

const repos = user.repositories.nodes;
const stars = repos.reduce((s, r) => s + r.stargazerCount, 0);

// Language sizes in bytes, summed over owned public non-fork repos.
const languages = {};
for (const r of repos) {
  for (const e of r.languages.edges) {
    const l = (languages[e.node.name] ??= { name: e.node.name, color: e.node.color, size: 0 });
    l.size += e.size;
  }
}

const days = user.contributionsCollection.contributionCalendar.weeks.flatMap((w) =>
  w.contributionDays.map((d) => ({ date: d.date, count: d.contributionCount, weekday: d.weekday })),
);

const data = {
  fetchedAt: new Date().toISOString(),
  login: user.login,
  name: user.name,
  followers: user.followers.totalCount,
  totals: {
    commits,
    pullRequests: user.pullRequests.totalCount,
    issues: user.issues.totalCount,
    stars,
    repos: user.repositories.totalCount,
  },
  calendar: {
    total: user.contributionsCollection.contributionCalendar.totalContributions,
    days,
  },
  languages: Object.values(languages).sort((a, b) => b.size - a.size),
  repos: repos.map((r) => ({
    name: r.name,
    description: r.description,
    url: r.url,
    stars: r.stargazerCount,
    forks: r.forkCount,
    language: r.primaryLanguage?.name ?? null,
    languageColor: r.primaryLanguage?.color ?? null,
    topics: r.repositoryTopics.nodes.map((n) => n.topic.name),
  })),
};

const out = join(here, 'data', 'github.json');
await mkdir(dirname(out), { recursive: true });
await writeFile(out, JSON.stringify(data, null, 2) + '\n');
console.log(
  `fetch: saved ${out} (${days.length} days, ${commits} commits, ${data.totals.repos} repos, ${data.languages.length} languages)`,
);
