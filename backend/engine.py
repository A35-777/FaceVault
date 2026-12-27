"""On-device face detection, alignment and recognition (YuNet + SFace via OpenCV DNN)."""
from __future__ import annotations

import base64
import hashlib
import io
import math
import os
import threading
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

from .config import MODEL_FILES, AppPaths

try:  # HEIC / HEIF support for iPhone and iCloud libraries
    import pillow_heif

    pillow_heif.register_heif_opener()
except Exception:  # pragma: no cover - optional dependency
    pillow_heif = None

Image.MAX_IMAGE_PIXELS = 300_000_000

DETECT_MAX_SIDE = 1280
MIN_DET_SCORE = 0.65
MAX_FACES = 64
# Version 2 = flip-enhanced embeddings + multi-view detection.  Stored on every
# face row so older indexes can be upgraded automatically on the next scan.
EMBEDDING_VERSION = 2
TTA_ENABLED = os.environ.get("FACEVAULT_TTA", "1").strip().lower() not in ("0", "false", "no", "off")
TILE_MIN_SIDE = 1800


class FaceError(Exception):
    """Base error for enrollment/analysis failures."""


class NoFaceError(FaceError):
    pass


class MultipleFacesError(FaceError):
    def __init__(self, count: int, faces: list[dict[str, Any]] | None = None):
        self.count = count
        self.faces = faces or []
        super().__init__(f"We found {count} faces. Pick the face you want to enroll.")


def embedding_to_bytes(embedding: np.ndarray) -> bytes:
    arr = np.asarray(embedding, dtype="<f4").reshape(-1)
    norm = float(np.linalg.norm(arr))
    if norm > 0:
        arr = arr / norm
    return arr.astype("<f4").tobytes()


def bytes_to_embedding(blob: bytes) -> np.ndarray:
    return np.frombuffer(blob, dtype="<f4").astype(np.float32)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def ensure_models(paths: AppPaths) -> tuple[Path, Path]:
    """Return paths to detector/recognizer models, downloading if they are missing."""
    resolved: dict[str, Path] = {}
    fallback_dir = paths.data_dir / "models"
    for key, spec in MODEL_FILES.items():
        candidates = [paths.models_dir / spec["filename"], fallback_dir / spec["filename"]]
        found = None
        for candidate in candidates:
            if candidate.exists() and candidate.stat().st_size >= spec["min_size"]:
                if spec.get("sha256") and _sha256(candidate) != spec["sha256"]:
                    continue
                found = candidate
                break
        if found is None:
            fallback_dir.mkdir(parents=True, exist_ok=True)
            target = fallback_dir / spec["filename"]
            tmp = target.with_suffix(".download")
            req = urllib.request.Request(spec["url"], headers={"User-Agent": "FaceVault/1.0"})
            with urllib.request.urlopen(req, timeout=120) as resp, open(tmp, "wb") as out:
                while True:
                    chunk = resp.read(1024 * 256)
                    if not chunk:
                        break
                    out.write(chunk)
            if target.exists():
                target.unlink()
            tmp.replace(target)
            if spec.get("sha256") and _sha256(target) != spec["sha256"]:
                raise RuntimeError(f"Downloaded model failed integrity check: {spec['filename']}")
            found = target
        resolved[key] = found
    return resolved["detector"], resolved["recognizer"]


def load_pil(source: str | Path | bytes | Image.Image) -> tuple[Image.Image, float | None]:
    """Load an image with EXIF orientation applied. Returns (RGB PIL image, taken_at epoch)."""
    taken_at: float | None = None
    if isinstance(source, Image.Image):
        im = source
        raw = None
    elif isinstance(source, (bytes, bytearray)):
        raw = Image.open(io.BytesIO(source))
        im = raw
    else:
        raw = Image.open(source)
        im = raw
    try:
        exif = None
        try:
            exif = raw.getexif()
        except Exception:
            exif = None
        if exif:
            date_raw = None
            try:
                date_raw = exif.get(36867) or exif.get(306)
                if not date_raw:
                    sub = exif.get_ifd(0x8769)
                    date_raw = sub.get(36867) if sub else None
            except Exception:
                date_raw = None
            if date_raw:
                try:
                    from datetime import datetime

                    dt = datetime.strptime(str(date_raw).strip()[:19], "%Y:%m:%d %H:%M:%S")
                    taken_at = dt.timestamp()
                except Exception:
                    taken_at = None
        try:
            im = ImageOps.exif_transpose(im)
        except Exception:
            pass
        if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
            rgba = im.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[-1])
            im = bg
        elif im.mode != "RGB":
            im = im.convert("RGB")
        if taken_at is not None and taken_at <= 0:
            taken_at = None
        return im, taken_at
    finally:
        if raw is not None:
            try:
                raw.close()
            except Exception:
                pass


def pil_to_bgr(im: Image.Image) -> np.ndarray:
    rgb = np.asarray(im, dtype=np.uint8)
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


@dataclass
class FaceResult:
    x: float
    y: float
    w: float
    h: float
    det_score: float
    quality: float
    blur: float
    brightness: float
    embedding: np.ndarray
    aligned: np.ndarray

    def public(self) -> dict[str, Any]:
        return {
            "x": round(self.x, 5), "y": round(self.y, 5), "w": round(self.w, 5), "h": round(self.h, 5),
            "det_score": round(self.det_score, 4), "quality": round(self.quality, 1),
            "blur": round(self.blur, 1), "brightness": round(self.brightness, 1),
        }


class FaceEngine:
    """Not thread-safe; create one instance per thread."""

    def __init__(self, paths: AppPaths):
        self.paths = paths
        det_path, rec_path = ensure_models(paths)
        self.detector = cv2.FaceDetectorYN.create(
            str(det_path), "", (640, 640), MIN_DET_SCORE, 0.3, 5000,
        )
        self.recognizer = cv2.FaceRecognizerSF.create(str(rec_path), "")
        self._lock = threading.Lock()

    def detect(self, bgr: np.ndarray, max_side: int = DETECT_MAX_SIDE, min_score: float = MIN_DET_SCORE,
               use_tta: bool | None = None, use_tiles: bool | None = None) -> list[FaceResult]:
        """Detect, align and embed every face in an image.

        Accuracy comes from three complementary passes:
        * the normal full-frame view,
        * a horizontally flipped view (test-time augmentation) whose embedding is
          averaged with the original — this is especially helpful for profile and
          three-quarter faces,
        * overlapping high-resolution tiles for large group photos, which finds
          small faces the full-frame pass can miss.

        Detections from all views are merged by bounding-box overlap, so a face
        seen twice is only returned once.
        """
        h0, w0 = bgr.shape[:2]
        if h0 < 8 or w0 < 8:
            return []
        if use_tta is None:
            use_tta = TTA_ENABLED
        if use_tiles is None:
            use_tiles = True
        with self._lock:
            base = self._detect_view(bgr, 0, 0, w0, h0, max_side, min_score, flip=False, orig_w=w0, orig_h=h0)
            detections = list(base)
            if use_tta:
                detections.extend(self._detect_view(bgr, 0, 0, w0, h0, max_side, min_score, flip=True, orig_w=w0, orig_h=h0))
            if use_tiles and max(h0, w0) >= TILE_MIN_SIDE and (len(base) >= 3 or len(base) == 0):
                detections.extend(self._detect_tiles(bgr, max_side, min_score, orig_w=w0, orig_h=h0))
            merged = self._merge_detections(detections)
        merged.sort(key=lambda f: (f.det_score, f.quality), reverse=True)
        return merged[:MAX_FACES]

    def _detect_view(self, bgr: np.ndarray, x0: int, y0: int, vw: int, vh: int, max_side: int,
                     min_score: float, flip: bool, orig_w: int, orig_h: int) -> list[FaceResult]:
        crop = bgr[y0:y0 + vh, x0:x0 + vw]
        if crop.size == 0:
            return []
        if flip:
            crop = cv2.flip(crop, 1)
        scale = min(1.0, max_side / float(max(vh, vw)))
        if scale < 1.0:
            work = cv2.resize(crop, (max(8, int(round(vw * scale))), max(8, int(round(vh * scale)))),
                              interpolation=cv2.INTER_AREA)
        else:
            work = crop
        wh = work.shape[1], work.shape[0]
        self.detector.setInputSize(wh)
        try:
            _, faces = self.detector.detect(work)
        except cv2.error:
            return []
        if faces is None or len(faces) == 0:
            return []
        results: list[FaceResult] = []
        ordered = sorted(faces.tolist(), key=lambda f: float(f[-1]), reverse=True)[:MAX_FACES]
        for row in ordered:
            score = float(row[-1])
            if score < min_score:
                continue
            x, y, w, h = [float(v) for v in row[:4]]
            x = max(0.0, min(x, float(wh[0] - 1)))
            y = max(0.0, min(y, float(wh[1] - 1)))
            w = max(1.0, min(w, float(wh[0]) - x))
            h = max(1.0, min(h, float(wh[1]) - y))
            arr = np.asarray(row, dtype=np.float32)
            try:
                aligned = self.recognizer.alignCrop(work, arr)
                feat = self.recognizer.feature(aligned).flatten().astype(np.float32)
            except cv2.error:
                continue
            norm = float(np.linalg.norm(feat))
            if not np.isfinite(norm) or norm <= 1e-6:
                continue
            feat = feat / norm
            gray = cv2.cvtColor(aligned, cv2.COLOR_BGR2GRAY)
            blur = float(cv2.Laplacian(gray, cv2.CV_64F).var())
            brightness = float(gray.mean())
            # Map the box from the working view back to original image pixels.
            cx = x / scale
            cy = y / scale
            cw = w / scale
            ch = h / scale
            if flip:
                cx = vw - (cx + cw)
            ox = x0 + cx
            oy = y0 + cy
            nx = max(0.0, min(1.0, ox / float(orig_w)))
            ny = max(0.0, min(1.0, oy / float(orig_h)))
            nw = max(1.0 / orig_w, min(1.0 - nx, cw / float(orig_w)))
            nh = max(1.0 / orig_h, min(1.0 - ny, ch / float(orig_h)))
            sharp_score = min(1.0, blur / 110.0)
            size_score = min(1.0, (cw / float(orig_w)) / 0.22)
            light_score = 1.0 - min(1.0, abs(brightness - 128.0) / 110.0)
            det_component = max(0.0, min(1.0, (score - 0.55) / 0.4))
            quality = 100.0 * (0.45 * det_component + 0.25 * sharp_score + 0.2 * size_score + 0.1 * light_score)
            # Keep the aligned crop upright for display; the embedding still comes
            # from the view that produced it.
            display_aligned = cv2.flip(aligned, 1) if flip else aligned
            results.append(FaceResult(
                x=nx, y=ny, w=nw, h=nh,
                det_score=score, quality=quality, blur=blur, brightness=brightness,
                embedding=feat, aligned=display_aligned,
            ))
        return results

    def _detect_tiles(self, bgr: np.ndarray, max_side: int, min_score: float,
                      orig_w: int, orig_h: int) -> list[FaceResult]:
        # 2x2 overlapping tiles (60% of each dimension) catch small faces in
        # high-resolution group photos without exploding the number of passes.
        tile_w = max(64, int(round(orig_w * 0.6)))
        tile_h = max(64, int(round(orig_h * 0.6)))
        xs = sorted({0, max(0, orig_w - tile_w)})
        ys = sorted({0, max(0, orig_h - tile_h)})
        out: list[FaceResult] = []
        for ty in ys:
            for tx in xs:
                out.extend(self._detect_view(bgr, tx, ty, tile_w, tile_h, max_side, min_score,
                                             flip=False, orig_w=orig_w, orig_h=orig_h))
        return out

    @staticmethod
    def _iou(a: FaceResult, b: FaceResult) -> float:
        ax2, ay2 = a.x + a.w, a.y + a.h
        bx2, by2 = b.x + b.w, b.y + b.h
        ix1, iy1 = max(a.x, b.x), max(a.y, b.y)
        ix2, iy2 = min(ax2, bx2), min(ay2, by2)
        iw, ih = max(0.0, ix2 - ix1), max(0.0, iy2 - iy1)
        inter = iw * ih
        if inter <= 0:
            return 0.0
        union = a.w * a.h + b.w * b.h - inter
        return inter / union if union > 0 else 0.0

    def _merge_detections(self, detections: list[FaceResult]) -> list[FaceResult]:
        merged: list[FaceResult] = []
        for det in sorted(detections, key=lambda d: (d.det_score, d.quality), reverse=True):
            best_idx, best_iou = -1, 0.0
            for i, existing in enumerate(merged):
                iou = self._iou(det, existing)
                if iou > best_iou:
                    best_iou, best_idx = iou, i
            if best_idx >= 0 and best_iou >= 0.45:
                existing = merged[best_idx]
                # Average the two embeddings (flip TTA / duplicate tile views).
                avg = existing.embedding + det.embedding
                norm = float(np.linalg.norm(avg))
                if norm > 1e-8:
                    existing.embedding = (avg / norm).astype(np.float32)
                if det.quality > existing.quality:
                    existing.aligned = det.aligned
                    existing.quality = det.quality
                    existing.blur = det.blur
                    existing.brightness = det.brightness
                existing.det_score = max(existing.det_score, det.det_score)
            else:
                merged.append(det)
        return merged

    def detect_pil(self, im: Image.Image, max_side: int = DETECT_MAX_SIDE) -> list[FaceResult]:
        return self.detect(pil_to_bgr(im), max_side=max_side)


class EngineProvider:
    """Lazily builds one FaceEngine per thread."""

    def __init__(self, paths: AppPaths):
        self.paths = paths
        self._local = threading.local()
        self._init_lock = threading.Lock()

    def get(self) -> FaceEngine:
        engine = getattr(self._local, "engine", None)
        if engine is None:
            with self._init_lock:
                engine = getattr(self._local, "engine", None)
                if engine is None:
                    engine = FaceEngine(self.paths)
                    self._local.engine = engine
        return engine


def _clamp01(v: float) -> float:
    return max(0.0, min(1.0, v))


def enrollment_quality(face: FaceResult) -> tuple[float, dict[str, Any], list[str]]:
    """Score a selfie 0-100 for enrollment and produce human-friendly feedback."""
    warnings: list[str] = []
    face_ratio = face.w
    size_score = _clamp01(face_ratio / 0.22)
    sharp_score = _clamp01(face.blur / 110.0)
    light_score = 1.0 - _clamp01(abs(face.brightness - 128.0) / 115.0)
    det_score = _clamp01((face.det_score - 0.6) / 0.35)
    quality = 100.0 * (0.30 * det_score + 0.25 * size_score + 0.30 * sharp_score + 0.15 * light_score)
    if face_ratio < 0.10:
        warnings.append("Move a little closer to the camera.")
    if face.blur < 35:
        warnings.append("The shot is a bit soft — hold steady and try better light.")
    if face.brightness < 55:
        warnings.append("It's quite dark. Face a window or light source.")
    elif face.brightness > 210:
        warnings.append("The shot is overexposed. Avoid strong backlight.")
    metrics = {
        "face_ratio": round(face_ratio, 4),
        "sharpness": round(face.blur, 1),
        "brightness": round(face.brightness, 1),
        "det_score": round(face.det_score, 4),
        "quality": round(quality, 1),
    }
    return quality, metrics, warnings


def _face_choice(face: FaceResult, index: int) -> dict[str, Any]:
    """Small public description of a detected face, used by the face picker."""
    thumb = ""
    try:
        ok, buf = cv2.imencode(".jpg", face.aligned, [int(cv2.IMWRITE_JPEG_QUALITY), 82])
        if ok:
            thumb = "data:image/jpeg;base64," + base64.b64encode(buf.tobytes()).decode("ascii")
    except Exception:
        thumb = ""
    return {
        "index": index,
        "quality": round(float(face.quality), 1),
        "det_score": round(float(face.det_score), 4),
        "x": round(float(face.x), 4), "y": round(float(face.y), 4),
        "w": round(float(face.w), 4), "h": round(float(face.h), 4),
        "thumb": thumb,
    }


def analyze_enrollment(engine: FaceEngine, image: str | Path | bytes, face_index: int | None = None) -> dict[str, Any]:
    """Detect and score the face to enroll.

    A solo selfie is enrolled automatically.  When several faces are present the
    caller receives ``MultipleFacesError`` with a thumbnail for each face, so the
    UI can let the user pick the right person instead of rejecting the photo.
    """
    im, _ = load_pil(image)
    faces = engine.detect_pil(im)
    if not faces:
        raise NoFaceError("No face found. Face the camera in good light and try again.")
    if face_index is None:
        if len(faces) > 1:
            raise MultipleFacesError(len(faces), [_face_choice(f, i) for i, f in enumerate(faces[:12])])
        face = faces[0]
    else:
        try:
            idx = int(face_index)
        except (TypeError, ValueError):
            raise FaceError("Choose which face to enroll and try again.")
        if idx < 0 or idx >= len(faces):
            raise FaceError("That face selection is no longer valid. Upload the photo again.")
        face = faces[idx]
    quality, metrics, warnings = enrollment_quality(face)
    if quality < 22:
        detail = warnings[0] if warnings else "The selfie is too low quality."
        raise FaceError(f"We need a clearer photo. {detail}")
    # Reject an extreme close-up where the detector only sees part of the face.
    if face.w > 0.97 or face.h > 0.97:
        raise FaceError("The face is cropped at the edges. Hold the camera a little further back.")
    return {"face": face, "quality": quality, "metrics": metrics, "warnings": warnings}


def analyze_selfie(engine: FaceEngine, image: str | Path | bytes) -> dict[str, Any]:
    """Backward-compatible solo-selfie analysis."""
    return analyze_enrollment(engine, image, face_index=None)
