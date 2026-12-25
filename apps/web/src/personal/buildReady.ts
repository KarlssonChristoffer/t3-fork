// The mark `t3-frontend.mjs` puts at the end of each page in our own frontend folder. The address
// says nothing: such a page rewrites it before the router reads it.
const OWN_PAGE = /^ t3-build \S+ $/;
const ANSWER_MS = 10_000;

export function servedFromOwnFolder(): boolean {
  return Array.from(document.childNodes).some(
    (node) => node.nodeType === Node.COMMENT_NODE && OWN_PAGE.test(node.nodeValue ?? ""),
  );
}

/** Whether our folder holds our UI for that app version. The app answers unknown paths with 200. */
export async function isBuildReady(version: string): Promise<boolean> {
  if (!servedFromOwnFolder()) return true;
  try {
    const answer = await fetch(`/builds/${encodeURIComponent(version)}.html`, {
      cache: "no-store",
      signal: AbortSignal.timeout(ANSWER_MS),
    });
    return answer.ok && (await answer.text()).endsWith(`<!-- t3-build ${version} -->\n`);
  } catch {
    return false;
  }
}
