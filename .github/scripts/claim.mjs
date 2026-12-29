import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const OPEN_LABELS = ["good first issue", "help wanted"];
const MAINTAINERS = ["OWNER", "MEMBER", "COLLABORATOR"];

const VERB = "(?:take(?: up)?|work(?:ing)? on|pick(?: up)?)";
const OBJECT =
  "(?:(?:this|it)(?: (?:one|issue|task))?(?: up)?|(?:the )?(?:issue )?#(\\d+)|(?:the )?issue)" +
  "(?=\\s*(?:$|[,;:()-]|(?:please|pls|on|now|and|if|for)\\b))";
const PATTERNS = [
  `\\b(?:can|could|may) i (?:please )?${VERB} ${OBJECT}`,
  `\\bi(?:'d| would) (?:like|love) to ${VERB} ${OBJECT}`,
  `\\bi (?:want|wanna)(?: to)? ${VERB} ${OBJECT}`,
  `\\bi(?:'m| am|'ll| will) (?:take|taking|pick(?:ing)? up|work(?:ing)? on) ${OBJECT}`,
  "\\bassign (?:this|it|the issue)(?: (?:one|issue))? to me\\b",
  "\\bassign me\\b",
].map((source) => new RegExp(source, "i"));

const WITHDRAWAL = /\b(unassign|no longer|won't be able|unable)\b/i;
const NEGATION = /\b(not|never|won't|can't|cannot|don't)\b/i;

export function isClaim(body, issueNumber) {
  const text = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/^\s*>.*$/gm, " ")
    .replace(/\u2019/g, "'");

  if (/^\s*\/claim\s*$/m.test(text)) return true;
  if (WITHDRAWAL.test(text)) return false;

  return text.split(/[.!?\n]+/).some((sentence) => {
    if (NEGATION.test(sentence)) return false;
    return PATTERNS.some((pattern) => {
      const match = pattern.exec(sentence.trim());
      return match !== null && (!match[1] || Number(match[1]) === issueNumber);
    });
  });
}

export function decide(comment, issue, openAssigned) {
  const { login, type } = comment.user;
  if (type !== "User" || MAINTAINERS.includes(comment.author_association)) return null;
  if (issue.pull_request || issue.state !== "open") return null;
  if (!issue.labels.some((label) => OPEN_LABELS.includes(label.name))) return null;
  if (!isClaim(comment.body ?? "", issue.number)) return null;
  if (issue.assignees.some((assignee) => assignee.login === login)) return null;
  if (issue.assignees.length > 0) return "taken";
  return openAssigned.some((other) => other.number !== issue.number) ? "busy" : "assign";
}

const AUTOMATED = "\n\n_This is an automated reply. The maintainer reviews pull requests personally._";

export function replyFor(decision, login, openAssigned) {
  const replies = {
    assign:
      `Hi @${login}, it's yours, and I've assigned you. Please read CONTRIBUTING.md, ` +
      "sign off your commits with `git commit -s`, and ask here if anything is unclear.",
    taken:
      `Hi @${login}, someone is already assigned to this one. ` +
      "Other issues labelled `good first issue` or `help wanted` may be free.",
    busy:
      `Hi @${login}, you're already assigned to #${openAssigned[0]?.number}, and it's one open issue per person. ` +
      "Finish it, or ask the maintainer to release it, then claim this one.",
  };
  return replies[decision] + AUTOMATED;
}

async function main() {
  const { comment, issue } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const { login } = comment.user;
  const repo = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;

  const api = async (path, payload) => {
    const response = await fetch(repo + path, {
      method: payload ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
      },
      body: payload && JSON.stringify(payload),
    });
    if (!response.ok) throw new Error(`${path} failed with ${response.status}`);
    return response.json();
  };

  if (!isClaim(comment.body ?? "", issue.number)) return;

  // The event payload can be stale when two people comment close together.
  const current = await api(`/issues/${issue.number}`);
  const openAssigned = (await api(`/issues?state=open&per_page=100&assignee=${encodeURIComponent(login)}`))
    .filter((item) => !item.pull_request && item.number !== issue.number);

  const decision = decide(comment, current, openAssigned);
  if (!decision) return;

  if (decision === "assign") {
    const updated = await api(`/issues/${issue.number}/assignees`, { assignees: [login] });
    // GitHub answers with success even when it silently drops a user it cannot assign.
    if (!updated.assignees.some((assignee) => assignee.login === login)) {
      throw new Error(`GitHub did not assign ${login}`);
    }
  }
  await api(`/issues/${issue.number}/comments`, { body: replyFor(decision, login, openAssigned) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
