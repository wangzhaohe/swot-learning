/**
 * Replicate leo-web's browser fs contract in Node to debug isomorphic-git.
 *
 * Usage:
 *   node git-diff-browser-contract-replica.cjs [repo-dir] [--buggy]
 *
 *   repo-dir  defaults to /Users/swot/app/leo-web (must contain node_modules/isomorphic-git)
 *   --buggy   restore the Bug 3 guard (err.code truthy) to reproduce the browser failure
 *
 * Only the fs.promises.* boundary is simulated: Uri.normalize, workspace.fs's
 * root-path error, and DOMException with numeric code = 8. The .git object
 * store, working tree, statusMatrix/readTree/resolveOid are all real.
 */
const fs = require("fs");
const path = require("path");

// Get the REPO path string
const REPO = process.argv[2] && !process.argv[2].startsWith("--")
                ? process.argv[2]
                : "/Users/swot/app/leo-web";
/*
 * node git-diff-browser-contract-replica.cjs --buggy
 * process.argv: [
 *   '/Users/swot/.nvm/versions/node/v22.21.1/bin/node',
 *   '/Users/swot/swot-learning/leo-web/git-diff-browser-contract-replica.cjs',
 *   '/Users/swot/app/leo-web',
 *   '--buggy'
 */

const BUGGY = process.argv.includes("--buggy");  // enabled by --buggy to reproduce Bug 3

let git;
try {
    git = require(path.join(REPO, "node_modules/isomorphic-git"));
} catch (e) {
    console.error(`Cannot load isomorphic-git from ${REPO}/node_modules`);
    process.exit(1);
}

// REPO is ready and isomorphic-git is loaded; start the replica.
// Replica of src/workspace.ts Uri + Fs
class Uri {
    // Example: new Uri("/src/../src/core/leoGit.ts")
    //   constructor calls Uri.normalize(...) -> "/src/core/leoGit.ts"
    //   this.resolves = ["src", "core", "leoGit.ts"]  (path segments)
    //   this.fsPath   = "/src/core/leoGit.ts"         (canonical path)
    // Root example (Bug 1): new Uri("/") -> resolves = [], fsPath = "/"
    //   Empty resolves means "workspace root"; ws.stat rejects it, so
    //   leoGit.ts's stat() returns directory stats before calling ws.stat.
    constructor(p) {
        const normalized = Uri.normalize(p);
        const parts = normalized.slice(1).split("/").filter(Boolean);
        this.resolves = parts;
        this.fsPath = "/" + parts.join("/");
    }
    static normalize(p) {
        // Walk segments left to right, resolving "." and "..":
        //   "/a//b/./c/../d" -> "/a/b/d"
        //   "/../x"          -> "/x"  (cannot pop above root)
        // Invalid input throws (same messages as src/workspace.ts):
        //   ""     -> Error("Path is empty")
        //   "a/b"  -> Error("URI must start with '/': a/b")
        if (!p) throw new Error("Path is empty");
        p = p.trim();
        if (!p.startsWith("/"))
            throw new Error(`URI must start with '/': ${p}`);
        const out = [];
        for (const seg of p.split("/")) {
            if (!seg || seg === ".") continue;
            if (seg === "..") {
                if (out.length) out.pop();
                continue;
            }
            out.push(seg);
        }
        return "/" + out.join("/");
    }
}
// Replica of src/workspace.ts Uri + Fs
const real = (uri) => path.join(REPO, ...uri.resolves); // arrow function

const ws = {
    stat: async (uri) => {
        if (uri.resolves.length === 0) {
            throw new Error(
                `Path points to workspace root; expected entry: ${uri.fsPath}`,
            );
        }
        try {
            const st = await fs.promises.stat(real(uri));
            return {
                type: st.isDirectory() ? "directory" : "file",
                size: st.size,
                mtime: st.mtimeMs,
            };
        } catch (e) {
            throw new DOMException(
                "A requested file or directory could not be found at the time an operation was processed.",
                "NotFoundError",
            );
        }
    },
    readDirectory: async (uri) => {
        const entries = await fs.promises.readdir(real(uri), {
            withFileTypes: true,
        });
        return entries.map((e) => [
            e.name,
            e.isDirectory() ? "directory" : "file",
        ]);
    },
    readFile: async (uri) => {
        try {
            return new Uint8Array(await fs.promises.readFile(real(uri)));
        } catch (e) {
            throw new DOMException(
                "A requested file or directory could not be found at the time an operation was processed.",
                "NotFoundError",
            );
        }
    },
    writeFile: async () => {},
    delete: async () => {},
    createDirectory: async () => {},
};
// Replica of fixed leoGit.ts
function toUri(p) {
    return new Uri(p.startsWith("/") ? p : "/" + p);
}
function makeStats(type, size, mtime) {
    const d = type === "directory";
    return {
        isFile: () => type === "file",
        isDirectory: () => d,
        isSymbolicLink: () => false,
        size: size ?? 0,
        mtimeMs: mtime ?? 0,
        mtime: mtime ?? 0,
        ctimeMs: mtime ?? 0,
        ctime: mtime ?? 0,
        mode: d ? 0o40000 : 0o100644,
        uid: 0,
        gid: 0,
        dev: 0,
        ino: 0,
    };
}
function toErrnoError(e, wrongTypeCode) {
    const err = e;
    if (BUGGY) {
        if (err && err.code) return e; // Bug 3: DOMException.code === 8 is truthy
    } else {
        if (err && typeof err.code === "string") return e;
    }
    const name = err && err.name;
    const msg = err && typeof err.message === "string" ? err.message : "";
    if (name === "NotFoundError" || msg.startsWith("Entry not found:")) {
        const r = new Error("ENOENT: no such file or directory");
        r.code = "ENOENT";
        return r;
    }
    if (name === "TypeMismatchError") {
        const r = new Error(`${wrongTypeCode}: wrong file type`);
        r.code = wrongTypeCode;
        return r;
    }
    return e;
}
const stat = async (p) => {
    const uri = toUri(p);
    if (uri.resolves.length === 0)
        return makeStats("directory", 0, 0);
    let st;
    try {
        st = await ws.stat(uri);
    } catch (e) {
        throw toErrnoError(e, "ENOTDIR");
    }
    return makeStats(st.type, st.size ?? 0, st.mtime ?? 0);
};
const adapter = {
    promises: {
        readFile: async (p, options) => {
            let bytes;
            try {
                bytes = await ws.readFile(toUri(p));
            } catch (e) {
                throw toErrnoError(e, "EISDIR");
            }
            const enc =
                typeof options === "string"
                    ? options
                    : options && options.encoding;
            if (enc === "utf8" || enc === "utf-8")
                return Buffer.from(bytes).toString("utf8");
            return bytes;
        },
        writeFile: async () => {},
        unlink: async () => {},
        readdir: async (p) => {
            try {
                return (await ws.readDirectory(toUri(p))).map(([name]) => name);
            } catch (e) {
                throw toErrnoError(e, "ENOTDIR");
            }
        },
        mkdir: async () => {},
        rmdir: async () => {},
        stat,
        lstat: stat,
        readlink: async () => {
            const e = new Error("ENOENT");
            e.code = "ENOENT";
            throw e;
        },
        symlink: async () => {
            const e = new Error("EPERM");
            e.code = "EPERM";
            throw e;
        },
    },
};
(async () => {
    console.log(`MODE: ${BUGGY ? "buggy (Bug 3 guard)" : "fixed"}  REPO: ${REPO}`);
    try {
        const rows = await git.statusMatrix({
            fs: adapter,
            dir: "/",
            gitdir: "/.git",
            ref: "HEAD",
            refresh: false,
        });
        const changed = rows.filter(([f, h, w]) => !(h === 1 && w === 1));
        // console.log('CHANGED:', changed);
        /* CHANGED: [
          [ 'learning.leojs', 0, 2, 0 ],
          [ 'myLeoSettings.leojs', 0, 2, 0 ],
          [ 'package-lock.json', 1, 2, 1 ],
          [ 'package.json', 1, 2, 1 ],
          [ 'src/commands/editFileCommands.ts', 1, 2, 1 ],
          [ 'src/core/leoGit.ts', 0, 2, 0 ],
          [ 'webpack.config.js', 1, 2, 1 ]
        ] */
        console.log("TOTAL ROWS:", rows.length, "CHANGED:", changed.length);

        for (const [f, h, w, s] of changed)
            console.log(`${h}/${w}/${s}  ${f}`);
    } catch (e) {
        console.error("THREW:", e.message);
        console.error(e.stack.split("\n").slice(0, 8).join("\n"));
    }
    // Mirror getChangedFiles('HEAD~5', 'HEAD~4'): resolveOid + flattenTree
    async function resolveOid(revspec) {
        // Example: revspec = "HEAD~5" -> caa55ce8...
        // isomorphic-git's resolveRef understands "HEAD" but not "~5", so we
        // resolve the base ref first and then walk first parents 5 times.
        const m = revspec.match(/^(.+?)(~)(\d+)$/);
        // For "HEAD~5": m[1] = "HEAD", m[2] = "~", m[3] = "5".
        // For "HEAD" (no match): resolveRef("HEAD") returns 429de71...
        if (!m)
            return await git.resolveRef({
                fs: adapter,
                dir: "/",
                gitdir: "/.git",
                ref: revspec,
            });
        // Step 1: "HEAD" -> oid 429de71... (the current commit).
        let oid = await git.resolveRef({
            fs: adapter,
            dir: "/",
            gitdir: "/.git",
            ref: m[1],
        });
        // Step 2: walk parent[0] 5 times (git's ~n follows first parents):
        //   1: 429de71 -> 2a81ffa (~1)
        //   2: 2a81ffa -> 3dd1050 (~2)
        //   3: 3dd1050 -> c6d87e2 (~3)
        //   4: c6d87e2 -> a9f93b5 (~4)
        //   5: a9f93b5 -> caa55ce (~5)
        for (let i = 0; i < parseInt(m[3], 10); i++) {
            const { commit } = await git.readCommit({
                fs: adapter,
                dir: "/",
                gitdir: "/.git",
                oid,
            });
            if (!commit.parent || !commit.parent.length)
                return "";
            oid = commit.parent[0];
        }
        return oid; // "HEAD~5" -> caa55ce8...
    }
    async function flattenTree(treeOid, prefix = "", out = new Map()) {
        // Example: flattenTree(oid1), where oid1 = caa55ce8... (HEAD~5).
        // readTree resolves a commit oid to its tree, then returns this
        // directory's entries: { path, type: "blob" | "tree", oid }.
        // At the top level prefix = "" and out = new Map() (shared by all
        // recursive calls, so every file ends up in the same flat table).
        const { tree } = await git.readTree({
            fs: adapter,
            dir: "/",
            gitdir: "/.git",
            oid: treeOid,
        });

        for (const entry of tree) {
            // Prefix + name gives the full path relative to the repo root:
            //   root (prefix = ""):       ".gitignore" -> ".gitignore"
            //   inside "src":             "body-manager.ts" -> "src/body-manager.ts"
            const p = prefix ? `${prefix}/${entry.path}` : entry.path;
            // Two cases:
            //   blob (file) -> out.set("src/body-manager.ts", "ec54242...")
            //   tree (dir)  -> flattenTree("0ea7ab4...", "src/commands", out)
            if (entry.type === "tree")
                await flattenTree(entry.oid, p, out);  // Recursive call
            else
                out.set(p, entry.oid);
        }
        return out;
        // Result: Map { ".gitignore" => "480c5f8...", "package.json" => "144a256...",
        //               "src/body-manager.ts" => "ec54242...", ... }
        // One line per file; comparing two such Maps by path/oid gives the diff.
    }
    try {
        const oid1 = await resolveOid("HEAD~5");
        const oid2 = await resolveOid("HEAD~4");
        const map1 = await flattenTree(oid1);
        const map2 = await flattenTree(oid2);

        // Example (continuing the Maps from flattenTree):
        //   map1 (HEAD~5): ".gitignore" => "480c5f8...", "package.json" => "144a256...",
        //                  "src/body-manager.ts" => "ec54242...", "webpack.config.js" => "aaaa111..."
        //   map2 (HEAD~4): ".gitignore" => "480c5f8...", "package.json" => "144a256...",
        //                  "src/body-manager.ts" => "ec54242...", "webpack.config.js" => "bbbb222...",
        //                  "src/core/leoGit.ts" => "cccc333..." (new file)
        // Step 1 - list all paths:
        //   [".gitignore", "package.json", "src/body-manager.ts",
        //    "webpack.config.js", "webpack.config.js", "src/core/leoGit.ts"]
        // Step 2 - keep paths whose blob oid is not equal:
        //   ".gitignore", "package.json", "src/body-manager.ts" -> same oid, dropped
        //   "webpack.config.js" -> "aaaa111..." !== "bbbb222..." -> modified
        //   "src/core/leoGit.ts" -> undefined !== "cccc333..." -> added
        // Step 3 - new Set(...) removes the duplicate "webpack.config.js":
        //   Set { "webpack.config.js", "src/core/leoGit.ts" }
        const changed = new Set(
            [...map1.keys(), ...map2.keys()].filter(
                (p) => map1.get(p) !== map2.get(p),
            ),
        );
        console.log(
            "HEAD~5..HEAD~4:",
            oid1.slice(0, 8),
            "->",
            oid2.slice(0, 8),
            "changed:",
            changed.size,
            [...changed].slice(0, 10),
        );
    } catch (e) {
        console.error("REV DIFF THREW:", e.message);
        console.error(e.stack.split("\n").slice(0, 8).join("\n"));
    }
})();
