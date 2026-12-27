"""Application paths and constants."""
from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

APP_NAME = "FaceVault"
APP_TAGLINE = "Every photo of you, found."
IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".jfif", ".png", ".webp", ".bmp", ".tif", ".tiff", ".heic", ".heif",
}
SKIP_DIRS = {
    "$RECYCLE.BIN", "System Volume Information", "node_modules", "__pycache__", ".git",
    ".svn", ".hg", ".Trash", ".Trashes", "FaceVault Trash", "_FaceVault Trash",
    ".facevault-trash", "AppData",
}

MODEL_FILES = {
    "detector": {
        "filename": "face_detection_yunet_2023mar.onnx",
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        "min_size": 150_000,
        "sha256": "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    },
    "recognizer": {
        "filename": "face_recognition_sface_2021dec.onnx",
        "url": "https://github.com/opencv/opencv_zoo/raw/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
        "min_size": 30_000_000,
        "sha256": "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    },
}


def default_data_dir() -> Path:
    env = os.environ.get("FACEVAULT_DATA")
    if env:
        return Path(env).expanduser().resolve()
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / APP_NAME
    return Path.home() / ".facevault"


def default_export_dir() -> Path:
    env = os.environ.get("FACEVAULT_EXPORT_DIR")
    if env:
        return Path(env).expanduser().resolve()
    home = Path.home()
    pictures = home / "Pictures"
    if pictures.exists() or sys.platform == "win32":
        return pictures / APP_NAME / "My Photos"
    return home / "FaceVault" / "My Photos"


def resource_dir() -> Path:
    """Directory that holds bundled read-only resources (static, models, bin)."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(getattr(sys, "_MEIPASS"))
    return Path(__file__).resolve().parent.parent


@dataclass
class AppPaths:
    resource_dir: Path = field(default_factory=resource_dir)
    data_dir: Path = field(default_factory=default_data_dir)
    export_dir: Path = field(default_factory=default_export_dir)

    def __post_init__(self) -> None:
        self.resource_dir = Path(self.resource_dir).resolve()
        self.data_dir = Path(self.data_dir).expanduser().resolve()
        self.export_dir = Path(self.export_dir).expanduser().resolve()
        self.static_dir = self.resource_dir / "static"
        self.models_dir = self.resource_dir / "models"
        self.bin_dir = self.resource_dir / "bin"
        self.db_path = self.data_dir / "facevault.db"
        self.thumbs_dir = self.data_dir / "thumbs"
        self.faces_dir = self.data_dir / "faces"
        self.selfies_dir = self.data_dir / "selfies"
        self.previews_dir = self.data_dir / "previews"
        self.trash_dir = self.data_dir / "trash"
        self.cache_dir = self.data_dir / "rclone-cache"
        self.tmp_dir = self.data_dir / "tmp"
        self.cert_dir = self.data_dir / "certs"

    def ensure(self) -> None:
        for folder in (
            self.data_dir, self.thumbs_dir, self.faces_dir, self.selfies_dir, self.previews_dir,
            self.trash_dir, self.cache_dir, self.tmp_dir, self.cert_dir,
        ):
            folder.mkdir(parents=True, exist_ok=True)


def is_loopback(host: str) -> bool:
    return host in {"127.0.0.1", "localhost", "::1"}
