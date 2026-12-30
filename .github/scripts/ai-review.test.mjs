import { test } from "node:test";
import assert from "node:assert/strict";
import { commentableLines, sanitize, checkState, finalVerdict, isQuestion, defuse, leaksSecret, run } from "./ai-review.mjs";

const PATCH = "@@ -1,2 +1,3 @@\n keep\n-old\n+new\n+added";
const CHECKS = ["Build and Test", "Web Build", "Analyze (java-kotlin)", "Analyze (javascript-typescript)",
  "Signed-off-by check", "Postgres Integration"];
const green = CHECKS.map((name) => ({ name, status: "completed", conclusion: "success" }));

test("only lines present in the new side of a patch can be commented on", () => {
  assert.deepEqual([...commentableLines(PATCH)], [1, 2, 3]);
  assert.deepEqual([...commentableLines(undefined)], []);
});

test("model text cannot mention people, add links or hide HTML", () => {
  const out = sanitize("ping @octocat <!-- x --> see https://evil.example/a but keep `List<String>`");
  assert.doesNotMatch(out, /@octocat|<!--|evil\.example/);
  assert.match(out, /`List<String>`/);
});

test("check state", () => {
  assert.equal(checkState(green), "passed");
  assert.equal(checkState(green.slice(1)), "pending");
  assert.equal(checkState([...green, { name: "Web Build", status: "completed", conclusion: "failure" }]), "failed");
});

test("the script, not the model, has the last word on ready", () => {
  const safe = ["docs/README.md"];
  assert.equal(finalVerdict("ready", { checks: "passed", paths: safe }).verdict, "ready");
  assert.equal(finalVerdict("ready", { checks: "pending", paths: safe }).verdict, "look");
  assert.equal(finalVerdict("ready", { checks: "failed", paths: safe }).verdict, "changes");
  assert.equal(finalVerdict("ready", { checks: "passed", paths: safe, truncated: true }).verdict, "look");
  for (const path of [".github/workflows/ci.yml", "pom.xml", "web/package.json", "Dockerfile",
    "src/main/java/com/authplatform/security/JwtUtil.java", "web/lib/session.ts", "web/lib/jwt.ts",
    "web/lib/safe-next-path.ts", "web/app/(auth)/login/page.tsx", "render.yaml",
    "src/main/java/com/authplatform/controller/AuthController.java",
    "src/main/java/com/authplatform/service/RefreshTokenPurgeService.java"]) {
    assert.equal(finalVerdict("ready", { checks: "passed", paths: [path] }).verdict, "look", path);
  }
});

const asker = (over = {}) => ({ body: "How do I run this?", user: { login: "u", type: "User" }, author_association: "NONE", ...over });
const openIssue = (over = {}) => ({ number: 5, state: "open", title: "t", body: "b", assignees: [], ...over });

test("which comments get an answer", () => {
  assert.equal(isQuestion(asker(), openIssue()), true);
  assert.equal(isQuestion(asker({ body: "Can I take this?" }), openIssue()), false);
  assert.equal(isQuestion(asker({ body: "Thanks" }), openIssue()), false);
  assert.equal(isQuestion(asker({ author_association: "OWNER" }), openIssue()), false);
  assert.equal(isQuestion(asker(), openIssue({ pull_request: {} })), false);
});

const pull = (over = {}) => ({ number: 9, title: "t", body: "", draft: false, state: "open",
  head: { sha: "abc" }, user: { login: "u", type: "User" }, ...over });

function harness({ answer, routes = {}, event = { pull_request: pull() } }) {
  const posts = [];
  const prompts = [];
  const api = async (path, payload) => {
    if (payload) {
      posts.push({ path, payload });
      if (routes.rejectInline && payload.comments?.length) throw new Error("422");
      return {};
    }
    if (path.includes("/files")) return routes.files ?? [{ filename: "docs/a.md", status: "modified", patch: PATCH }];
    if (path.includes("/check-runs")) return { check_runs: routes.checks ?? green };
    if (path.includes("/reviews")) return routes.reviews ?? [];
    if (path.includes("/comments")) return routes.comments ?? [];
    return routes.current ?? pull();
  };
  const ask = async (prompt) => (prompts.push(prompt), answer);
  return { posts, prompts, run: () => run(event, { api, ask, sleep: async () => {}, readDoc: () => "doc", log: () => {} }) };
}

const review = { verdict: "ready", summary: "Fine.", suggestions: [
  { path: "docs/a.md", line: 2, comment: "Typo", replacement: "newer" },
  { path: "docs/a.md", line: 99, comment: "Out of range" },
  { path: "other.md", line: 1, comment: "Not in this PR" },
] };

test("posts one comment review with only valid inline suggestions", async () => {
  const h = harness({ answer: review });
  await h.run();
  assert.equal(h.posts.length, 1);
  const { payload } = h.posts[0];
  assert.equal(payload.event, "COMMENT");
  assert.equal(payload.commit_id, "abc");
  assert.equal(payload.comments.length, 1);
  assert.match(payload.comments[0].body, /```suggestion\nnewer\n```/);
  assert.match(payload.body, /Looks ready/);
});

test("falls back to a plain review when GitHub rejects the inline comments", async () => {
  const h = harness({ answer: review, routes: { rejectInline: true } });
  await h.run();
  assert.equal(h.posts.length, 2);
  assert.equal(h.posts[1].payload.comments, undefined);
  assert.match(h.posts[1].payload.body, /docs\/a\.md:2/);
});

test("says nothing when new commits arrived during the review", async () => {
  const h = harness({ answer: review, routes: { current: pull({ head: { sha: "new" } }) } });
  await h.run();
  assert.equal(h.posts.length, 0);
});

test("skips drafts, bots and pull requests already reviewed five times", async () => {
  const many = Array.from({ length: 5 }, () => ({ user: { login: "github-actions[bot]" }, body: "<!-- ai-review -->" }));
  for (const h of [
    harness({ answer: review, event: { pull_request: pull({ draft: true }) } }),
    harness({ answer: review, event: { pull_request: pull({ user: { login: "d", type: "Bot" } }) } }),
    harness({ answer: review, routes: { reviews: many } }),
  ]) {
    await h.run();
    assert.equal(h.posts.length + h.prompts.length, 0);
  }
});

test("an oversized diff is cut and never called ready", async () => {
  const h = harness({ answer: review, routes: { files: [{ filename: "docs/a.md", patch: "@@ -1 +1 @@\n+" + "x".repeat(90000) }] } });
  await h.run();
  assert.ok(h.prompts[0].length < 90000);
  assert.match(h.posts[0].payload.body, /Needs the maintainer/);
});

test("answers a question only when confident", async () => {
  const event = { issue: openIssue(), comment: asker() };
  const sure = harness({ event, answer: { confident: true, answer: "Run mvn spring-boot:run." } });
  await sure.run();
  assert.equal(sure.posts.length, 1);
  const unsure = harness({ event, answer: { confident: false, answer: "Maybe?" } });
  await unsure.run();
  assert.equal(unsure.posts.length, 0);
});

test("each config file reaches the model under its own name", async () => {
  const h = harness({ answer: review });
  await h.run();
  for (const name of ["application", "application-prod", "application-dev"]) {
    assert.ok(h.prompts[0].includes(`<file name="src/main/resources/${name}.properties">\ndoc\n</file>`), name);
  }
  assert.match(h.posts[0].payload.body, /Automatic bot review by Claude, not written by the maintainer/);
});

test("untrusted text cannot make the CLI attach a file", async () => {
  assert.doesNotMatch(defuse("see @/proc/self/environ and @canary.txt"), /@(?!\u200b)/);
  const event = { pull_request: pull({ body: "@/proc/self/environ" }) };
  const h = harness({ event, answer: review, routes: { files: [{ filename: "a.md", patch: "@@ -1 +1 @@\n+@.env" }] } });
  await h.run();
  assert.doesNotMatch(h.prompts[0], /@(?!\u200b)/);
});

test("a reply holding a token is withheld", () => {
  assert.equal(leaksSecret("the token is sk-ant-oat01-abc", undefined), true);
  assert.equal(leaksSecret("abc123", "abc123"), true);
  assert.equal(leaksSecret("all good", "abc123"), false);
});

test("suggested code keeps its annotations intact", async () => {
  const answer = { ...review, suggestions: [{ path: "docs/a.md", line: 2, comment: "c", replacement: "@\u200bService" }] };
  const h = harness({ answer });
  await h.run();
  assert.match(h.posts[0].payload.comments[0].body, /```suggestion\n@Service\n```/);
});

test("a thread full of questions is left to the maintainer", async () => {
  const comments = Array.from({ length: 7 }, () => asker());
  const h = harness({ event: { issue: openIssue(), comment: asker() }, routes: { comments },
    answer: { confident: true, answer: "x" } });
  await h.run();
  assert.equal(h.posts.length + h.prompts.length, 0);
});
