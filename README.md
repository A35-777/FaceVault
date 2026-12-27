# FaceVault

**Private, on-device photo organizer for multiple people.** Enroll yourself, family and friends once; FaceVault finds everyone in every photo across local folders and folders already synced from OneDrive, iCloud Drive, Google Drive or Dropbox — then lets you review, gather, organize and safely clean up.

Everything runs locally. Photos and face signatures are never uploaded anywhere. No cloud account, no cloud infrastructure, no telemetry.

---

## Download (Windows — no setup)

1. Go to the **[Latest Release](https://github.com/A35-777/FaceVault/releases/latest)** and download **`FaceVault-windows-x64.zip`**.
2. Extract the entire zip folder (keep `_internal/` next to `FaceVault.exe`).
3. Double-click **`FaceVault.exe`** — FaceVault opens immediately in its own desktop window. No Python, installer, or extra setup required.

> **First-launch notes for Windows:**
> - Because the app is not code-signed yet, Windows SmartScreen may show a warning: click **More info → Run anyway**.
> - On a brand-new Windows PC without the Visual C++ runtime, install the [Microsoft Visual C++ Redistributable (x64)](https://aka.ms/vs/17/release/vc_redist.x64.exe) if Windows reports a missing DLL.
> - All your data stays locally in `%LOCALAPPDATA%\FaceVault`, and exports go to `%USERPROFILE%\Pictures\FaceVault\My Photos`.

---

## Highlights

### Multi-person recognition
- Enroll as many people as you like — each gets their own face profile and sample bank.
- A photo can match several people at once.
- **Face Scan** has a person switcher and **Add person** flow.
- Group photos open a **face picker** so you choose the right person instead of being rejected.
- **My Photos** has person chips: Everyone / each person.
- **Library** has a “Classify by” selector, so tabs read “With Mom”, “Maybe Mom”, “Not Mom”, etc.
- **Clean Up** has a “Who are you keeping?” multi-select. Keep photos with one or several people, clear the rest.
- **People** shows enrolled people plus discovered recurring faces. Name, merge, split, dismiss, or click **Recognize** to enroll a discovered person with their best faces as samples.
- Per-person sensitivity sliders let you tune each person independently.

### Review Studio + active learning
- A dedicated **Review** page for “Maybe” photos.
- Keyboard shortcuts: `Y` confirm, `N` reject, `S` skip, `U` undo last.
- **Yes** adds the face as a new sample for that person.
- **No** stores the face as a hard negative, so similar faces stop matching that person.
- Undo restores the queue and removes the added sample.
- In the lightbox, click any face to confirm it or assign it to another person — including creating a new person from that face.

### Accuracy engine
- **Flip-enhanced embeddings** (test-time augmentation) for every face and sample.
- **Multi-view detection**: full frame + mirrored view + overlapping high-resolution tiles for large group photos.
- **Multi-prototype matching**: quality-weighted centroid + best individual samples + top-2 mean.
- **Margin rule**: close calls between two enrolled people become “Maybe” instead of a confident match.
- **Hard-negative suppression** from rejected review photos.
- **Per-person thresholds** and automatic re-index of older embeddings on the next scan.

### Smart cleanup
- **Near-duplicate detection** using 64-bit perceptual hashes; the sharpest, highest-quality copy is marked **Keep**.
- **Blurry photo filter** using Laplacian sharpness scores.
- Clean Up Studio can clear photos without your people, no-face photos, “Maybe” photos, blurry photos, and near-duplicates.
- Everything goes to restorable **Vault Trash** first. Nothing is permanently deleted until you empty the trash.

### UI/UX
- New **Review** page with large photo + face crop + one-key decisions.
- New **People** tools: split groups, merge groups, per-person sensitivity, feedback counts.
- New **Storage** page focused on local and already-synced folders.
- New **Overview** review card and accuracy-upgrade banner.
- New app icon on the Windows executable and PWA.
- Lightbox face assignment, multi-person badges, colored face boxes, and per-person chips.

---

## Quick start (from source)

Requirements: **Python 3.15+** on Windows, macOS or Linux.

```powershell
python -m pip install -r requirements.txt
python app.py
```

`python app.py` opens the native desktop window (Edge WebView2 on Windows) and falls back to an app-mode browser window if needed.

Other launch modes:

```powershell
python app.py --browser                 # app-mode browser window
python app.py --server --port 8765      # web / PWA server only
python app.py --server --host 0.0.0.0 --port 8765 --ssl
python app.py --port 8766               # desktop app on a specific port
```

On Windows you can also double-click `FaceVault.bat` or run `.\run.ps1`.

### Standalone Windows app

Build the bundled executable (includes `static/` and `models/`, plus the app icon):

```powershell
python -m PyInstaller FaceVault.spec --noconfirm
```

Run:

```text
dist\FaceVault\FaceVault.exe
```

The executable starts the local server and opens the desktop window. If port 8765 is busy, it automatically picks the next free port and opens the right URL. Use `FaceVault.exe --port 8766` to choose a port explicitly.

> **Important:** build with `FaceVault.spec` (or pass `--add-data` for `static` and `models`). A build without those folders starts the API but returns `{"detail":"Not Found"}` for the UI.

---

## Using FaceVault

1. **Add photos** — Storage → add a local folder, or a OneDrive / iCloud Drive / Google Drive / Dropbox folder that is already synced to this PC. Run a scan.
2. **Add your people** — Face Scan → **Add person** → enter a name → start the camera or upload a photo.
   - A solo photo enrolls immediately.
   - A group photo opens a face picker; choose the right face.
   - Add 2–3 angles per person for the best accuracy.
3. **Review close calls** — Review → confirm or reject “Maybe” photos with `Y` / `N`. Every answer improves matching.
4. **Browse** — My Photos has a person switcher. Library has a “Classify by” selector and a Blurry tab.
5. **People** — name, merge, split, or recognize discovered groups; tune per-person sensitivity.
6. **Clean Up** — choose people to keep, gather photos into `Year / Year-Month` folders, clear the rest, and clear near-duplicates or blurry photos. Everything is restorable from Vault Trash.
7. **Export** — gather selected photos from Library/My Photos, or use Clean Up Studio for person-based export.

### Face Scan tips

- Face the light; avoid sunglasses, hats and heavy filters.
- One person per photo is easiest. Group photos work through the face picker.
- Add a second and third angle for better coverage of side profiles and lighting changes.
- Sensitivity presets (Strict / Balanced / Lenient) apply to everyone instantly; per-person overrides are in People.

---

## Accuracy engine details

| Stage | What FaceVault does |
|---|---|
| Detection | YuNet ONNX at up to 1280 px, plus a horizontally flipped pass and overlapping 60% tiles for large group photos. Duplicate boxes are merged by IoU. |
| Embedding | SFace ONNX. The aligned face and its mirrored view are both embedded and averaged, making the signature more stable for profile, rotated and mirrored photos. |
| Enrollment | Quality-weighted sample bank per person. Samples are checked against the same person and against other enrolled people (lookalike warning). |
| Matching | For each face and each person: `0.55 × centroid + 0.30 × best sample + 0.15 × top-2 mean`. A margin rule downgrades close calls between two enrolled people to “Maybe”. |
| Active learning | Confirmed faces become new samples. Rejected faces become hard negatives that suppress similar future matches. |
| Grouping | Quality-weighted greedy clustering with a second centroid-merge pass. Faces confidently matching any enrolled person are excluded. Names and IDs are preserved by member overlap. |
| Duplicates | 64-bit difference hash (dHash) with multi-index Hamming-distance grouping. |
| Sharpness | Laplacian variance on a bounded grayscale copy; used for blurry cleanup and best-copy selection. |

Older indexes are detected automatically (`accuracy.pending_upgrade`). The next library scan re-indexes those faces with the new embedding version and computes hashes/sharpness. Existing matches keep working in the meantime.

---

## Privacy & safety

- Face detection, embeddings, matching, review learning and grouping run on this device.
- No account, no telemetry, no cloud AI, no cloud uploads.
- Originals are only read during indexing. Files change only when you explicitly clean up, move or gather them.
- Cleanup is preview-first, count-checked (409 if the library changed), and restorable from Vault Trash.
- Server mode on a non-loopback host auto-generates an access key unless `FACEVAULT_ACCESS_KEY` is set.

---

## Docker (web / PWA server)

```powershell
docker build -t facevault .
docker run --rm -p 8765:8765 -v facevault-data:/data -v facevault-export:/export -e FACEVAULT_ACCESS_KEY=choose-a-key facevault
```

Open `http://localhost:8765`. The PWA can be installed from the browser; the service worker caches the app shell for offline use.

---

## Configuration

| Option | Environment | Default |
|---|---|---|
| Data folder | `FACEVAULT_DATA` | `%LOCALAPPDATA%\FaceVault` (Windows) / `~/.facevault` |
| Export folder | `FACEVAULT_EXPORT_DIR` | `~/Pictures/FaceVault/My Photos` |
| Access key | `FACEVAULT_ACCESS_KEY` | none for loopback desktop mode |
| Flip TTA | `FACEVAULT_TTA=0` to disable | enabled |

CLI flags: `--server`, `--browser`, `--host`, `--port`, `--data-dir`, `--export-dir`, `--access-key`, `--ssl`, `--ssl-certfile`, `--ssl-keyfile`.

---

## API overview

Legacy single-profile endpoints remain compatible:

- `GET/PATCH/DELETE /api/profile`
- `POST /api/profile/enroll` (optional `face_index`)
- `DELETE /api/profile/samples/{sample_id}`

Multi-person endpoints:

- `GET /api/people` — enrolled people + discovered clusters
- `POST /api/people` — create a person
- `PATCH /api/people/{person_id}` — rename/update a person (or rename a cluster)
- `DELETE /api/people/{person_id}` — remove a person (or dismiss a cluster)
- `POST /api/people/{person_id}/samples` — enroll a sample (`face_index` optional)
- `DELETE /api/people/{person_id}/samples/{sample_id}`
- `POST /api/people/{person_id}/reset`
- `GET /api/people/selection-summary?person_ids=a,b`
- `POST /api/people/recompute`
- `POST /api/people/clusters/{cluster_id}/promote`
- `POST /api/people/clusters/{cluster_id}/split`
- `GET /api/people/clusters/{cluster_id}/faces`
- `POST /api/people/clusters/merge`
- `GET /api/photos?person_id=<id|any>&filter=...` (`filter=blurry` supported)
- `POST /api/cleanup/preview|execute` with `options.person_ids`, `options.include_blurry`
- `POST /api/export/preview|execute` with `options.person_ids`

Review / active learning:

- `GET /api/review/queue?person_id=...`
- `POST /api/feedback` — `{person_id, photo_id, face_id, label: "confirm"|"reject"}`
- `DELETE /api/feedback/{feedback_id}` — undo a correction

Smart cleanup:

- `GET /api/duplicates?threshold=8`

When a group photo is uploaded without `face_index`, the API returns HTTP 422 with `code: "MultipleFacesError"` and a `faces` array containing thumbnails and quality scores for the face picker.

---

## Tests

```powershell
python -m pytest tests/test_api.py tests/test_multi_person.py -q
```

The suite covers health/auth, legacy profile compatibility, multi-person enrollment, group-photo face picking, per-person and union photo views, cleanup/restore, export preview, cluster promotion/split/merge, person CRUD validation, per-person sensitivity, review feedback confirm/reject/undo, duplicates, blurry cleanup, old-database migration, automatic embedding upgrade and flip-TTA stability.

---

## Project layout

```text
app.py                  launcher (native window / browser / server)
backend/
  api.py                FastAPI routes
  matching.py           multi-person matching, feedback learning, duplicates, summaries
  engine.py             YuNet + SFace, flip TTA, multi-view detection, face picker
  clusters.py           grouping, naming, merge, split, promote
  indexer.py            resumable background indexing, dHash, sharpness
  actions.py            cleanup, trash, export, sources
  db.py                 SQLite schema + migration
  storage.py            local folder discovery
static/                 PWA frontend (vanilla JS modules + CSS)
models/                 YuNet detector + SFace recognizer ONNX
assets/icon.ico         Windows app icon
tests/                  pytest suite + fixtures
FaceVault.spec          PyInstaller build definition (bundles static/models + icon)
```


---

## License

Open source under the [MIT License](LICENSE).
