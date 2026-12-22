"""Pinned file reads, bounded directory listings and atomic output publication."""
import os
import stat
import sys
import tempfile
import base64
import threading
from collections import namedtuple
from contextlib import contextmanager

from workbench_protocol import CommandError


def canonical(path):
    return os.path.normcase(os.path.realpath(os.path.abspath(path)))


def inside(path, root):
    try:
        return os.path.commonpath([root, path]) == root
    except ValueError:  # Different Windows drives
        return False


def filesystem_root(path):
    return os.path.splitdrive(path)[0] + os.sep


def default_browse_roots(path):
    root = filesystem_root(path)
    if os.name != "nt":
        return [root]
    import ctypes
    get_drives = ctypes.WinDLL("kernel32", use_last_error=True).GetLogicalDrives
    get_drives.argtypes = ()
    get_drives.restype = ctypes.c_uint32
    mask = get_drives()
    if not mask:
        raise ctypes.WinError(ctypes.get_last_error())
    roots = [chr(ord("A") + index) + ":\\" for index in range(26) if mask & (1 << index)]
    if os.path.normcase(root) not in [os.path.normcase(item) for item in roots]:
        roots.append(root)  # A UNC working directory need not have a mapped drive.
    return roots


def opened_path(fd):
    if os.name != "nt":
        if os.path.isdir("/proc/self/fd"):
            return canonical("/proc/self/fd/%d" % fd)
        return None
    import msvcrt
    return windows_handle_path(msvcrt.get_osfhandle(fd))


def windows_handle_path(handle):
    import ctypes
    from ctypes import wintypes
    resolve = ctypes.WinDLL("kernel32", use_last_error=True).GetFinalPathNameByHandleW
    resolve.argtypes = (wintypes.HANDLE, wintypes.LPWSTR, wintypes.DWORD, wintypes.DWORD)
    resolve.restype = wintypes.DWORD
    size = resolve(handle, None, 0, 0)
    if not size:
        raise ctypes.WinError(ctypes.get_last_error())
    result = ctypes.create_unicode_buffer(size + 1)
    if not resolve(handle, result, len(result), 0):
        raise ctypes.WinError(ctypes.get_last_error())
    path = result.value
    if path.startswith("\\\\?\\UNC\\"):
        path = "\\\\" + path[8:]
    elif path.startswith("\\\\?\\"):
        path = path[4:]
    return path


@contextmanager
def directory_paths(path):
    if os.name == "nt":
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
        kernel.CreateFileW.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = (wintypes.HANDLE,)
        # Keep the opened directory in place for the entire enumeration.
        handle = kernel.CreateFileW(path, 0x80, 3, None, 3, 0x02000000, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            pinned = windows_handle_path(handle)
            yield pinned, pinned
        finally:
            kernel.CloseHandle(handle)
    elif os.path.isdir("/proc/self/fd"):
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            yield opened_path(fd), "/proc/self/fd/%d" % fd
        finally:
            os.close(fd)
    else:
        yield path, path


def input_fingerprint(info):
    return (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns,info.st_ctime_ns)


FileReference = namedtuple("FileReference", "selected resolved stamp")


class WorkbenchInputSource:
    def __init__(self, owner, stream, path, actual, limits, verify_name):
        self.owner, self.stream = owner, stream
        self.verify_name = verify_name
        self.name = os.path.basename(path)
        before = os.fstat(stream.fileno())
        self.size, self.stamp = before.st_size, input_fingerprint(before)
        self.reference = FileReference(path, actual, self.stamp)
        if self.size > limits["maxBytes"]:
            raise CommandError("FILE_LIMIT","Input exceeds the streamed file limit")
        self.chunk_bytes = limits["chunkBytes"]
        self.closed = False
        self.lock = threading.Lock()

    def close(self):
        # A pending bounded read owns its descriptor until its finally block.
        # Cancellation must not wait for filesystem I/O under the service lock.
        self.closed = True
        if self.lock.acquire(False):
            try:
                self.release()
            finally:
                self.lock.release()

    def release(self):
        if self.owner is not None:
            owner, self.owner = self.owner, None
            owner.__exit__(None,None,None)

    def read_chunk(self, offset):
        content = self.read_bytes(offset)
        return {"offset":offset,"data":base64.b64encode(content).decode("ascii"),"eof":offset+len(content) == self.size}

    def verify_unchanged(self):
        # The descriptor may already be closed. Recheck the selected name,
        # including redirected parent directories, without reopening for data.
        try:
            if self.verify_name() == self.stamp:
                return
        except OSError as error:
            raise CommandError("FILE_CHANGED", "File unavailable after reading") from error
        raise CommandError("FILE_CHANGED", "File changed before publishing the result")

    def read_bytes(self, offset):
        if type(offset) is not int or offset < 0 or offset > self.size:
            raise CommandError("INVALID_ARGUMENT","Invalid input byte offset")
        if not self.lock.acquire(False):
            raise CommandError("INVALID_STATE","Input source is busy")
        try:
            if self.closed:
                raise CommandError("INVALID_STATE","Input source is closed")
            if input_fingerprint(os.fstat(self.stream.fileno())) != self.stamp:
                raise CommandError("FILE_CHANGED","File changed while reading")
            self.stream.seek(offset)
            expected = min(self.chunk_bytes,self.size-offset)
            content = bytearray()
            while len(content) < expected:
                chunk = self.stream.read(expected-len(content))
                if not chunk:
                    break
                content.extend(chunk)
            if len(content) != expected or input_fingerprint(os.fstat(self.stream.fileno())) != self.stamp:
                raise CommandError("FILE_CHANGED","File changed while reading")
            return content
        finally:
            self.lock.release()
            # A close may lose the nonblocking lock immediately before this
            # unlock. Recheck afterwards so neither side misses descriptor
            # cleanup; a later close can acquire the now available lock itself.
            if self.closed:
                self.close()


class WorkbenchFiles:
    def __init__(self, roots, state_path, private_dir, log):
        self.restricted = bool(roots)
        self.default_path = os.path.realpath(os.path.abspath(roots[0] if roots else os.getcwd()))
        self.roots = [os.path.realpath(os.path.abspath(path)) for path in roots] if roots else default_browse_roots(self.default_path)
        if self.restricted and any(not os.path.isdir(path) for path in self.roots):
            raise CommandError("NOT_DIRECTORY", "Expected a browse root directory")
        self._roots = [canonical(path) for path in self.roots]
        self.private = canonical(private_dir)
        self.state = canonical(state_path)
        self.log = log

    def protected(self, path):
        path = canonical(path)
        if self.log.contains(path):
            return True
        state, private = self.state, self.private
        if sys.platform == "darwin":
            import unicodedata
            try:
                if os.path.samefile(path, state):
                    return True
            except FileNotFoundError:
                pass
            except PermissionError:
                return True
            path, state, private = (unicodedata.normalize("NFD", p).casefold() for p in (path, state, private))
        return path in (state, state + ".lock") or path.startswith(state + ".tmp.") or inside(path, private)

    def check(self, path, browser):
        path = os.path.realpath(os.path.abspath(path))
        if self.protected(path) or (browser and self.restricted and not any(inside(canonical(path), root) for root in self._roots)):
            raise CommandError("ACCESS_DENIED", "Path is outside the available files")
        return path

    @contextmanager
    def regular(self, path, browser, include_path=False):
        actual = self.check(path, browser)
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        fd = os.open(actual, flags)
        with os.fdopen(fd, "rb", buffering=0) as stream:
            pinned = opened_path(fd)
            if pinned:
                self.check(pinned, browser)
            elif not os.path.samestat(os.stat(actual), os.fstat(fd)):
                raise CommandError("FILE_CHANGED", "File changed while opening")
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise CommandError("FILE_LIMIT", "Expected a regular file")
            yield (stream, actual) if include_path else stream

    def read(self, path, browser):
        with self.regular(path, browser) as stream:
            before = os.fstat(stream.fileno())
            if before.st_size > 16 * 1024 * 1024:
                raise CommandError("FILE_LIMIT", "Expected a regular file under 16 MiB")
            content = bytearray()
            while len(content) <= before.st_size:
                chunk = stream.read(min(65536,before.st_size + 1 - len(content)))
                if not chunk:
                    break
                content.extend(chunk)
            after = os.fstat(stream.fileno())
            if (len(content), after.st_size, after.st_mtime_ns, after.st_ctime_ns) != (
                    before.st_size, before.st_size, before.st_mtime_ns, before.st_ctime_ns):
                raise CommandError("FILE_CHANGED", "File changed while reading")
        return {"name": os.path.basename(path), "text": content.decode("utf-8", "replace")}

    def open_source(self, path, browser, limits):
        owner = self.regular(path,browser,include_path=True)
        stream, actual = owner.__enter__()
        def verify_name():
            if self.check(path, browser) != actual:
                return None
            if os.name == "nt":
                # CPython's Windows stat and fstat can report different ctime
                # fields. Compare like handles and repeat path authorization.
                with self.regular(path, browser, include_path=True) as (probe, resolved):
                    if resolved == actual:
                        return input_fingerprint(os.fstat(probe.fileno()))
                    return None
            return input_fingerprint(os.stat(actual))
        try:
            return WorkbenchInputSource(owner,stream,path,actual,limits,verify_name)
        except Exception:
            owner.__exit__(None,None,None)
            raise

    def restore_source(self, reference, limits):
        # A previous CLI read may have been outside the browser roots. A
        # saved reference never carries that permission into a new connection.
        try:
            if self.check(reference.selected, True) != reference.resolved:
                raise CommandError("FILE_CHANGED", "Selected file has moved")
            source = self.open_source(reference.selected, True, limits)
        except OSError as error:
            raise CommandError("FILE_CHANGED", "Saved file is unavailable") from error
        if source.reference != reference:
            source.close()
            raise CommandError("FILE_CHANGED", "Saved file has changed")
        return source

    def list(self, path, query="", number=1, browser=True, prefix=False):
        path = self.check(path or self.default_path, browser)
        if not isinstance(number, int) or number < 1 or not isinstance(query, str):
            raise CommandError("INVALID_ARGUMENT", "Invalid directory query")
        entries = []
        with directory_paths(path) as (actual, directory):
            path = self.check(actual, browser)
            with os.scandir(directory) as listing:
                for entry in listing:
                    is_dir = entry.is_dir(follow_symlinks=False)
                    matches = entry.name.startswith(query) if prefix else query.casefold() in entry.name.casefold()
                    if matches and (is_dir or entry.is_file(follow_symlinks=False)) and not self.protected(os.path.join(path, entry.name)):
                        entries.append({"name": entry.name, "directory": is_dir})
                        if len(entries) > 50000:
                            raise CommandError("DIRECTORY_LIMIT", "Narrow the directory filter")
        entries.sort(key=lambda entry: (not entry["directory"], entry["name"]))
        roots = self.roots
        if not self.restricted and not any(inside(canonical(path), root) for root in self._roots):
            roots = roots + [filesystem_root(path)]
        return {"path": path, "roots": roots, "entries": entries[(number - 1)*100:number*100],
                "number": number, "total": len(entries)}

    def output(self, path, text, overwrite):
        parent = os.path.realpath(os.path.dirname(path))
        path = os.path.join(parent, os.path.basename(path))
        self.check(path, False)
        if not isinstance(text, str):
            raise CommandError("INVALID_ARGUMENT", "Expected export text")
        contents = text.encode("utf8")
        fd, filename = tempfile.mkstemp(prefix=".ngb-export-",dir=parent)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(contents)
                stream.flush()
                os.fsync(stream.fileno())
            if overwrite:
                os.replace(filename, path)
            else:
                os.link(filename, path)
            return {"path": path, "bytes": len(contents)}
        finally:
            if os.path.exists(filename):
                os.unlink(filename)
