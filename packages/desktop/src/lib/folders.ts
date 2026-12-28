import { current } from "./computers";
import { SERVER_URL } from "./server";

// The folders of the computer that the server runs on. The server reads a
// path as people type it: `~/work` and `work` are both in the home folder.

const FOLDER = `${SERVER_URL}/api/experimental/folder`;

async function read<T>(res: Response): Promise<T> {
  const answer = (await res.json()) as T & { message: string };
  if (!res.ok) throw new Error(answer.message);
  return answer;
}

/** The names of the folders in a folder, and where the home folder is. */
export async function readFolder(path: string) {
  const res = await current.ask(`${FOLDER}?${new URLSearchParams({ path })}`);
  return read<{ home: string; folders: string[] }>(res);
}

/** Where the folder is, which is made if it is new. */
export async function chooseFolder(path: string): Promise<string> {
  const res = await current.ask(FOLDER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return (await read<{ path: string }>(res)).path;
}
