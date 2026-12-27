"""Storage adapters: local & synced cloud folders plus universal rclone remotes."""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable, Iterator

from .config import IMAGE_EXTENSIONS, SKIP_DIRS, AppPaths

IS_WINDOWS = sys.platform == "win32"
REMOTE_RE = re.compile(r"^([A-Za-z0-9_.\- ]+):(.*)$")
RCLONE_TIMEOUT = 1800


class StorageError(Exception):
    pass


# --------------------------------------------------------------------------- paths
def norm_path(path: str | Path) -> str:
    p = Path(str(path)).expanduser()
    try:
        p = p.resolve(strict=False)
    except OSError:
        p = p.absolute()
    return str(p)


def is_within(base: str | Path, target: str | Path) -> bool:
    try:
        base_s = os.path.normcase(os.path.abspath(str(base)))
        target_s = os.path.normcase(os.path.abspath(str(target)))
        return os.path.commonpath([base_s, target_s]) == base_s
    except (ValueError, OSError):
        return False


def is_same_path(a: str | Path, b: str | Path) -> bool:
    return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))


def iter_local_images(root: Path, skip_roots: Iterable[Path] = (), max_files: int | None = None,
                      time_budget: float | None = None) -> Iterator[tuple[str, Path, int, float]]:
    """Yield (relative path, absolute path, size, mtime) for images under root."""
    root = Path(root)
    skip_resolved = []
    for s in skip_roots:
        try:
            skip_resolved.append(os.path.normcase(str(Path(s).resolve(strict=False))))
        except OSError:
            pass
    started = time.monotonic()
    count = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        if time_budget is not None and time.monotonic() - started > time_budget:
            return
        cur = os.path.normcase(os.path.abspath(dirpath))
        if any(cur == s or cur.startswith(s + os.sep) for s in skip_resolved):
            dirnames[:] = []
            continue
        kept = []
        for d in dirnames:
            if d.startswith(".") or d in SKIP_DIRS or d.startswith("$"):
                continue
            child = os.path.normcase(os.path.join(dirpath, d))
            if any(child == s or child.startswith(s + os.sep) for s in skip_resolved):
                continue
            kept.append(d)
        dirnames[:] = sorted(kept)
        for fn in sorted(filenames):
            if time_budget is not None and time.monotonic() - started > time_budget:
                return
            if fn.startswith("."):
                continue
            ext = os.path.splitext(fn)[1].lower()
            if ext not in IMAGE_EXTENSIONS:
                continue
            full = Path(dirpath) / fn
            try:
                st = full.stat()
            except OSError:
                continue
            if not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, root)
            yield rel.replace("\\", "/"), full, int(st.st_size), float(st.st_mtime)
            count += 1
            if max_files is not None and count >= max_files:
                return


def estimate_photos(root: Path, limit: int = 5000, budget: float = 1.8,
                    skip_roots: Iterable[Path] = ()) -> tuple[int, bool]:
    """Quick bounded photo count for a folder. Returns (count, truncated)."""
    count = 0
    for _ in iter_local_images(root, skip_roots=skip_roots, max_files=limit, time_budget=budget):
        count += 1
    return count, count >= limit


# --------------------------------------------------------------------------- discovery
@dataclass
class Candidate:
    provider: str
    label: str
    path: str
    name: str
    reason: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {"provider": self.provider, "label": self.label, "path": self.path, "name": self.name, "reason": self.reason}


def _home() -> Path:
    return Path.home()


def _add_candidate(found: list[Candidate], provider: str, label: str, path: Path | str, reason: str = "") -> None:
    try:
        p = Path(path).expanduser()
        if not p.is_dir():
            return
        resolved = norm_path(p)
    except OSError:
        return
    if any(is_same_path(resolved, c.path) for c in found):
        return
    found.append(Candidate(provider, label, resolved, p.name or resolved, reason))


def _windows_cloud_drives() -> list[tuple[str, str]]:
    """Detect mapped Google Drive / OneDrive drive letters on Windows."""
    out: list[tuple[str, str]] = []
    if not IS_WINDOWS:
        return out
    try:
        import ctypes
        import string

        k32 = ctypes.windll.kernel32
        for letter in string.ascii_uppercase:
            root = f"{letter}:\\"
            if not os.path.exists(root):
                continue
            if k32.GetDriveTypeW(root) != 4:  # DRIVE_REMOTE
                continue
            buf = ctypes.create_unicode_buffer(261)
            try:
                ok = k32.GetVolumeInformationW(root, buf, 261, None, None, None, None, 0)
            except Exception:
                ok = 0
            label = buf.value if ok else ""
            low = label.lower()
            if "google" in low:
                my_drive = Path(root) / "My Drive"
                out.append(("google_drive", str(my_drive if my_drive.is_dir() else Path(root))))
            elif "onedrive" in low:
                out.append(("onedrive", root))
    except Exception:
        pass
    return out


def discover_locations(skip_roots: Iterable[Path] = ()) -> list[dict[str, Any]]:
    """Find likely photo sources: Local Pictures, OneDrive, iCloud Drive, Google Drive, Dropbox."""
    home = _home()
    found: list[Candidate] = []

    # Google Drive (mounted virtual drive or synced folder)
    for provider, p in _windows_cloud_drives():
        _add_candidate(found, provider, "Google Drive" if provider == "google_drive" else "OneDrive", p, "Mounted cloud drive")
    for p in [home / "Google Drive", home / "My Drive", home / "Google Drive" / "My Drive"]:
        _add_candidate(found, "google_drive", "Google Drive", p, "Synced folder")
    for env in ("GoogleDrive", "GOOGLE_DRIVE"):
        if os.environ.get(env):
            _add_candidate(found, "google_drive", "Google Drive", os.environ[env], "Synced folder")

    # OneDrive roots (personal + work/school accounts)
    roots: list[Path] = []
    for env in ("OneDrive", "OneDriveConsumer", "OneDriveCommercial"):
        if os.environ.get(env):
            roots.append(Path(os.environ[env]))
    roots.append(home / "OneDrive")
    try:
        roots.extend(sorted(home.glob("OneDrive - *")))
    except OSError:
        pass
    for root in roots:
        _add_candidate(found, "onedrive", "OneDrive", root, "Synced folder")

    # iCloud Drive / iCloud Photos for Windows
    for p in [home / "iCloudDrive", home / "iCloud Photos", home / "Pictures" / "iCloud Photos"]:
        _add_candidate(found, "icloud", "iCloud Drive" if p.name == "iCloudDrive" else "iCloud Photos", p, "Synced folder")
    for env in ("iCloudDrive", "ICLOUD_DRIVE"):
        if os.environ.get(env):
            _add_candidate(found, "icloud", "iCloud Drive", os.environ[env], "Synced folder")

    # Dropbox
    for p in [home / "Dropbox", home / "Dropbox (Personal)", home / "Dropbox (Business)"]:
        _add_candidate(found, "dropbox", "Dropbox", p, "Synced folder")
    try:
        for p in sorted(home.glob("Dropbox (*)")):
            _add_candidate(found, "dropbox", "Dropbox", p, "Synced folder")
    except OSError:
        pass

    # Local Pictures and Downloads
    _add_candidate(found, "local", "Pictures", home / "Pictures", "This PC")
    _add_candidate(found, "local", "Downloads", home / "Downloads", "This PC")

    # A specific folder beats a broad parent (e.g. iCloud Photos inside Pictures).
    specific = [c for c in found if c.provider != "local"]
    specific_paths = [c.path for c in specific]
    final: list[Candidate] = []
    for c in found:
        if c.provider == "local" and any(is_within(sp, c.path) and not is_same_path(sp, c.path) for sp in specific_paths):
            # Pictures contains a detected cloud folder: still keep Pictures but label it clearly.
            c.reason = "Includes synced cloud folders"
        if any(is_within(other.path, c.path) and not is_same_path(other.path, c.path) and other.provider != "local" for other in found if other is not c):
            if c.provider != "local":
                continue
        final.append(c)

    skip = [Path(s) for s in skip_roots]
    results = []
    for c in final:
        count, truncated = estimate_photos(Path(c.path), skip_roots=skip)
        d = c.to_dict()
        d.update({"exists": True, "photo_count": count, "truncated": truncated})
        results.append(d)
    # providers with likely photos first, local Pictures last
    results.sort(key=lambda d: (d["provider"] == "local", -min(d["photo_count"], 100000)))
    return results


# --------------------------------------------------------------------------- rclone
def find_rclone(paths: AppPaths) -> Path | None:
    candidates: list[Path] = []
    env = os.environ.get("FACEVAULT_RCLONE")
    if env:
        candidates.append(Path(env))
    exe_name = "rclone.exe" if IS_WINDOWS else "rclone"
    candidates.append(paths.bin_dir / exe_name)
    # PyInstaller onefile unpacks binaries to _MEIPASS; one-dir keeps them beside resources.
    candidates.append(Path(sys.executable).resolve().parent / exe_name)
    candidates.append(Path(sys.executable).resolve().parent / "bin" / exe_name)
    which = shutil.which("rclone")
    if which:
        candidates.append(Path(which))
    if IS_WINDOWS:
        local = os.environ.get("LOCALAPPDATA", "")
        if local:
            candidates.append(Path(local) / "Programs" / "rclone" / "rclone.exe")
        candidates.append(Path("C:/Program Files/rclone/rclone.exe"))
    for c in candidates:
        try:
            if c.is_file():
                return c
        except OSError:
            continue
    return None


def _creation_flags() -> int:
    if IS_WINDOWS:
        return getattr(subprocess, "CREATE_NO_WINDOW", 0)
    return 0


class RcloneAdapter:
    def __init__(self, paths: AppPaths):
        self.paths = paths
        self.exe = find_rclone(paths)

    @property
    def available(self) -> bool:
        return self.exe is not None

    def _run(self, args: list[str], timeout: float = 60.0, check: bool = True) -> subprocess.CompletedProcess:
        if not self.exe:
            raise StorageError("rclone is not installed. Install rclone to connect cloud drives directly.")
        cmd = [str(self.exe)] + args
        try:
            proc = subprocess.run(
                cmd, capture_output=True, timeout=timeout, creationflags=_creation_flags(),
                encoding="utf-8", errors="replace",
            )
        except subprocess.TimeoutExpired as exc:
            raise StorageError("The cloud operation timed out.") from exc
        except OSError as exc:
            raise StorageError(f"Could not start rclone: {exc}") from exc
        if check and proc.returncode != 0:
            msg = (proc.stderr or proc.stdout or "rclone command failed").strip().splitlines()
            short = msg[-1] if msg else "rclone command failed"
            raise StorageError(short[:400])
        return proc

    def version(self) -> str | None:
        if not self.available:
            return None
        try:
            out = self._run(["version"], timeout=10).stdout.strip().splitlines()
            return out[0] if out else None
        except StorageError:
            return None

    def list_remotes(self) -> list[dict[str, str]]:
        if not self.available:
            return []
        proc = self._run(["listremotes"], timeout=15, check=False)
        if proc.returncode != 0:
            return []
        remotes = []
        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line or line.startswith("#") or line.startswith(";"):
                continue
            name = line.rstrip(":")
            if name:
                remotes.append({"name": name, "remote": line if line.endswith(":") else line + ":"})
        return remotes

    def list_files(self, remote_path: str, timeout: float = RCLONE_TIMEOUT) -> list[dict[str, Any]]:
        remote_path = normalize_remote_path(remote_path)
        proc = self._run(
            ["lsjson", "--recursive", "--files-only", "--no-mimetype", remote_path],
            timeout=timeout,
        )
        try:
            data = json.loads(proc.stdout or "[]")
        except json.JSONDecodeError as exc:
            raise StorageError("Unexpected response while listing the cloud folder.") from exc
        files: list[dict[str, Any]] = []
        for entry in data:
            if entry.get("IsDir"):
                continue
            rel = str(entry.get("Path", "")).replace("\\", "/").lstrip("/")
            if not rel:
                continue
            filename = str(entry.get("Name") or rel.rsplit("/", 1)[-1])
            ext = os.path.splitext(filename)[1].lower()
            if ext not in IMAGE_EXTENSIONS or filename.startswith("."):
                continue
            mtime = 0.0
            mt = entry.get("ModTime")
            if mt:
                try:
                    mtime = datetime.fromisoformat(str(mt).replace("Z", "+00:00")).timestamp()
                except ValueError:
                    mtime = 0.0
            files.append({
                "rel_path": rel,
                "filename": filename,
                "ext": ext,
                "size": int(entry.get("Size") or 0),
                "mtime": mtime,
            })
        files.sort(key=lambda f: f["rel_path"].lower())
        return files

    def copy_to(self, remote_file: str, local_path: Path, timeout: float = RCLONE_TIMEOUT) -> None:
        local_path = Path(local_path)
        local_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = local_path.with_name(local_path.name + ".part")
        self._run(["copyto", remote_file, str(tmp), "--retries", "2", "--low-level-retries", "4"], timeout=timeout)
        if not tmp.exists():
            raise StorageError("The cloud download did not produce a file.")
        os.replace(tmp, local_path)

    def download_to(self, remote_file: str, local_path: Path, timeout: float = RCLONE_TIMEOUT) -> None:
        self.copy_to(remote_file, Path(local_path), timeout=timeout)

    def move_remote(self, src: str, dst: str, timeout: float = 600.0) -> None:
        self._run(["moveto", src, dst, "--retries", "2"], timeout=timeout)

    def delete_remote_file(self, remote_file: str, timeout: float = 300.0) -> None:
        self._run(["deletefile", remote_file], timeout=timeout)

    def upload_file(self, local_path: Path, remote_file: str, timeout: float = 900.0) -> None:
        self._run(["copyto", str(local_path), remote_file, "--retries", "2"], timeout=timeout)

    def launch_config(self) -> None:
        """Open an interactive rclone config terminal (only meaningful on the local desktop)."""
        if not self.exe:
            raise StorageError("rclone is not installed.")
        if IS_WINDOWS:
            # `start` needs a shell; the rclone path is quoted to be safe.
            subprocess.Popen(
                f'start "FaceVault Cloud Setup" cmd /k ""{self.exe}" config"',
                shell=True,
            )
        else:
            raise StorageError("Run 'rclone config' in a terminal on the server, then refresh remotes.")


def normalize_remote_path(remote_path: str) -> str:
    remote_path = str(remote_path).strip()
    m = REMOTE_RE.match(remote_path)
    if not m:
        raise StorageError("Remote paths look like  gdrive:Photos  or  onedrive:  (remote name, colon, folder).")
    name, rest = m.group(1), m.group(2).strip()
    rest = rest.replace("\\", "/").strip("/")
    return f"{name}:{rest}" if rest else f"{name}:"


def split_remote(remote_path: str) -> tuple[str, str]:
    m = REMOTE_RE.match(normalize_remote_path(remote_path))
    if not m:
        raise StorageError("Invalid remote path.")
    return m.group(1), m.group(2)


def join_remote(remote_root: str, rel_path: str) -> str:
    root = normalize_remote_path(remote_root)
    rel = str(rel_path).replace("\\", "/").lstrip("/")
    if root.endswith(":"):
        return root + rel
    return root + "/" + rel


def cache_path_for(paths: AppPaths, source_id: int, rel_path: str) -> Path:
    base = (paths.cache_dir / str(source_id)).resolve()
    clean_parts = [p for p in str(rel_path).replace("\\", "/").split("/") if p not in ("", ".", "..")]
    if not clean_parts:
        raise StorageError("Invalid remote file path.")
    target = (base.joinpath(*clean_parts)).resolve()
    if not is_within(base, target):
        raise StorageError("Invalid remote file path.")
    return target
