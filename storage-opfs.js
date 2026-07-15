/**
 * OPFS storage adapter — the browser twin of engine.ts's nodeStorage().
 *
 * Maps the engine's Storage interface onto the Origin Private File System
 * (navigator.storage.getDirectory()), which is where the mobile satellite
 * keeps its working copy (Architecture/mobile-satellite-spec.md §3). Browser
 * target only; imports from engine.ts are type-only, so the compiled file
 * stands alone.
 *
 * Durability differences from the desktop adapter, both deliberate:
 *
 * - writeText and writeTextDurable are the same operation here. An OPFS
 *   createWritable() stream writes into a swap file that replaces the target
 *   atomically on close — every write gets the tmp+rename guarantee for free,
 *   and there is no separate fsync to call.
 * - openAppend is durable per BATCH, not per line: appended lines land when
 *   the handle closes (one atomic swap), not one by one. A crash mid-batch
 *   loses the whole batch of archive appends but leaves the claimed log in
 *   place, so the engine's existing crash recovery re-runs it — the same
 *   duplicate-create-once risk specification.md §5 already accepts.
 *
 * Error mapping: NotFoundError → code "ENOENT" (the engine's claim loop keys
 * on it). Other DOMExceptions keep their name in the message and carry no
 * retryable code, so the engine's Windows-sharing retry loops fall straight
 * through — there is nothing to retry in single-tab OPFS.
 */
function coded(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}
function translate(exc, file) {
    if (exc instanceof DOMException && exc.name === "NotFoundError") {
        return coded("ENOENT", `${file}: not found`);
    }
    if (exc instanceof DOMException) {
        return new Error(`${file}: ${exc.name}: ${exc.message}`);
    }
    return exc instanceof Error ? exc : new Error(String(exc));
}
function segments(file) {
    return file.split("/").filter((part) => part !== "" && part !== ".");
}
export function opfsStorage(root) {
    async function dirOf(parts, create) {
        let dir = root;
        for (const part of parts) {
            dir = await dir.getDirectoryHandle(part, { create });
        }
        return dir;
    }
    async function fileOf(file, create = false) {
        const parts = segments(file);
        const name = parts.pop();
        if (name === undefined)
            throw coded("ENOENT", `${file}: empty path`);
        const dir = await dirOf(parts, create);
        return dir.getFileHandle(name, { create });
    }
    async function writeWhole(file, text) {
        try {
            const handle = await fileOf(file, true);
            const writable = await handle.createWritable();
            await writable.write(text);
            await writable.close(); // atomic swap onto the target
        }
        catch (exc) {
            throw translate(exc, file);
        }
    }
    async function removeFile(file) {
        const parts = segments(file);
        const name = parts.pop();
        if (name === undefined)
            throw coded("ENOENT", `${file}: empty path`);
        try {
            const dir = await dirOf(parts, false);
            await dir.removeEntry(name);
        }
        catch (exc) {
            throw translate(exc, file);
        }
    }
    return {
        async exists(file) {
            try {
                await fileOf(file);
                return true;
            }
            catch {
                // Not a file (or a missing parent); a directory of this name still counts.
                try {
                    await dirOf(segments(file), false);
                    return true;
                }
                catch {
                    return false;
                }
            }
        },
        async readText(file) {
            try {
                const handle = await fileOf(file);
                return await (await handle.getFile()).text();
            }
            catch (exc) {
                throw translate(exc, file);
            }
        },
        async writeText(file, text) {
            await writeWhole(file, text);
        },
        async writeTextDurable(file, text) {
            await writeWhole(file, text);
        },
        async rename(src, dst) {
            let handle;
            try {
                handle = await fileOf(src);
            }
            catch (exc) {
                throw translate(exc, src); // ENOENT here is what claimLog's race check reads
            }
            const dstParts = segments(dst);
            const dstName = dstParts.pop();
            if (dstName === undefined)
                throw coded("ENOENT", `${dst}: empty path`);
            try {
                const dstDir = await dirOf(dstParts, false);
                await handle.move(dstDir, dstName);
            }
            catch (exc) {
                // move() missing or refusing to overwrite: copy-then-delete. The copy
                // itself is still an atomic swap onto dst; a crash before the delete
                // leaves src behind, which the engine already tolerates (a stale
                // .tmp is rewritten; pending+claimed both present trips the explicit
                // another-claim check for hand repair).
                if (exc instanceof DOMException && exc.name === "NotFoundError")
                    throw translate(exc, dst);
                const text = await (await handle.getFile()).text();
                await writeWhole(dst, text);
                await removeFile(src);
            }
        },
        async mkdirp(dir) {
            try {
                await dirOf(segments(dir), true);
            }
            catch (exc) {
                throw translate(exc, dir);
            }
        },
        async listDir(dir) {
            try {
                const handle = await dirOf(segments(dir), false);
                const names = [];
                for await (const name of handle.keys())
                    names.push(name);
                return names;
            }
            catch (exc) {
                throw translate(exc, dir);
            }
        },
        async unlink(file) {
            await removeFile(file);
        },
        async syncDir() {
            // OPFS writes are durable at close(); there is no directory to fsync.
        },
        async openAppend(file) {
            try {
                const handle = await fileOf(file, true);
                let position = (await handle.getFile()).size;
                const writable = await handle.createWritable({ keepExistingData: true });
                const encoder = new TextEncoder();
                const appender = {
                    async appendLine(text) {
                        const bytes = encoder.encode(text + "\n");
                        await writable.write({ type: "write", position, data: bytes });
                        position += bytes.byteLength;
                    },
                    async close() {
                        await writable.close(); // the whole batch lands atomically here
                    },
                };
                return appender;
            }
            catch (exc) {
                throw translate(exc, file);
            }
        },
    };
}
