import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import { cli, commit, git, preset, readText, repo, temporaryFolder, use, usePreset, write } from "./fixture.js";

const servers: Server[] = [];
afterAll(() => servers.forEach((server) => server.close()));

interface Comment {
  id: number;
  body: string;
  user: { type: string };
  author_association: string;
}

/** The part of GitHub's API that is used. A fork gets a token that can read but not write. */
async function github({ fork = false, comments = [] as Comment[], author = { type: "Bot", association: "NONE" } } = {}) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => {
      const { method, url = "" } = request;
      requests.push(`${method} ${url.split("?")[0]}`);
      const reply = (status: number, body: unknown): void => {
        response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      };
      if (method === "GET") return reply(200, comments);
      if (fork) return reply(403, { message: "Resource not accessible by integration" });
      const { body } = JSON.parse(data) as { body: string };
      if (method === "POST") {
        comments.push({ id: comments.length + 1, body, user: { type: author.type }, author_association: author.association });
        return reply(201, comments.at(-1));
      }
      const comment = comments.find(({ id }) => url.endsWith(`/comments/${id}`))!;
      comment.body = body;
      return reply(200, comment);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, comments, requests };
}

const levels = (level: string) => ({ "eslint-config-acme": preset(level === "warn" ? "1.0.0" : "2.0.0", { "no-var": level }) });

function pullRequest() {
  const dir = repo({ files: { "src/a.js": "", "eslint.config.js": usePreset }, packages: levels("warn") }, { packages: levels("error") });
  const events = temporaryFolder();
  const push = async (url: string, more: NodeJS.ProcessEnv = {}) => {
    const shas = { base: { sha: git(dir, "rev-parse", "main") }, head: { sha: git(dir, "rev-parse", "HEAD") } };
    write(events, { "event.json": { pull_request: { number: 7, ...shas } }, "summary.md": "" });
    const result = await cli(["--format", "github"], dir, {
      GITHUB_API_URL: url,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: path.join(events, "event.json"),
      GITHUB_REPOSITORY: "me/app",
      GITHUB_STEP_SUMMARY: path.join(events, "summary.md"),
      GITHUB_TOKEN: "token",
      ...more,
    });
    return { ...result, summary: readText(path.join(events, "summary.md")) };
  };
  return { dir, push };
}

test.for([
  ["the job's own token", { type: "Bot", association: "NONE" }],
  ["a personal token", { type: "User", association: "MEMBER" }],
] as const)("F8: three pushes with %s leave one comment, which is up to date", async ([, author]) => {
  const outsider = { id: 99, body: "<!-- config-ripple -->\nnot yours", user: { type: "User" }, author_association: "NONE" };
  const { url, comments } = await github({ comments: [outsider], author });
  const { dir, push } = pullRequest();
  expect((await push(url)).code).toBe(0);
  expect(comments).toHaveLength(2);
  expect(comments[1]!.body).toContain("| `no-var` | `warn` | `error` | all 2 |");

  write(dir, { "notes.md": "second push" });
  commit(dir, "second");
  await push(url);
  use(dir, levels("warn"));
  commit(dir, "third: undo the upgrade");
  await push(url);
  expect(comments).toHaveLength(2);
  expect(comments[1]!.body).toContain("Nothing to check");
  expect(comments[0]!.body).toBe(outsider.body);
});

test("F9: a pull request from a fork still shows the result in the job summary", async () => {
  const { url, comments, requests } = await github({ fork: true });
  const { code, stdout, summary } = await pullRequest().push(url);
  expect(code).toBe(0);
  expect(requests).toContain("POST /repos/me/app/issues/7/comments");
  expect(comments).toEqual([]);
  expect(summary).toContain("| `no-var` | `warn` | `error` | all 2 |");
  expect(stdout).toContain("this job may not write comments");
});

test("no comment is made when there is nothing to say, or without a token", async () => {
  const { url, comments, requests } = await github();
  const { dir, push } = pullRequest();
  expect((await push(url, { GITHUB_TOKEN: "" })).summary).toContain("`no-var`");
  expect(requests).toEqual([]);
  use(dir, levels("warn"));
  commit(dir, "undo");
  expect((await push(url)).summary).toContain("Nothing to check");
  expect(comments).toEqual([]);
});

test("a check that cannot finish corrects the older comment", async () => {
  const { url, comments } = await github();
  const { dir, push } = pullRequest();
  await push(url);
  write(dir, { node_modules: null });
  const { code, summary } = await push(url);
  expect(code).toBe(2);
  expect(summary).toContain("could not finish");
  expect(comments).toHaveLength(1);
  expect(comments[0]!.body).toContain("could not finish");
});

test("pull_request_target is refused", async () => {
  const { url, requests } = await github();
  const { code, stderr } = await pullRequest().push(url, { GITHUB_EVENT_NAME: "pull_request_target" });
  expect(code).toBe(2);
  expect(stderr).toContain('Use the "pull_request" trigger');
  expect(requests).toEqual([]);
});
