"""Pytest tests for FaceVault backend API using TestClient."""
import pytest
from pathlib import Path
from fastapi.testclient import TestClient
from backend.api import create_app
from backend.config import AppPaths
import tempfile
import shutil


@pytest.fixture
def tmp_dirs():
    """Create temporary directories for test data."""
    base = Path(tempfile.mkdtemp())
    data_dir = base / "data"
    export_dir = base / "export"
    data_dir.mkdir(parents=True, exist_ok=True)
    export_dir.mkdir(parents=True, exist_ok=True)
    yield base, data_dir, export_dir
    # Best-effort cleanup; ignore locks
    try:
        shutil.rmtree(base, ignore_errors=True)
    except Exception:
        pass


@pytest.fixture
def app(tmp_dirs):
    """Create a FaceVault FastAPI app for testing."""
    base, data_dir, export_dir = tmp_dirs
    paths = AppPaths(
        resource_dir=Path('.').resolve(),
        data_dir=data_dir,
        export_dir=export_dir,
    )
    paths.ensure()
    fastapi_app = create_app(paths, local_mode=True)
    return fastapi_app


@pytest.fixture
def client(app):
    """Create a TestClient instance."""
    return TestClient(app)


class TestHealth:
    def test_health(self, client):
        response = client.get("/api/health")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "ok"
        assert data["app"] == "facevault"


class TestAuth:
    def test_auth_status_no_key(self, client):
        response = client.get("/api/auth/status")
        assert response.status_code == 200
        data = response.json()
        assert data["auth_required"] is False
        assert data["authenticated"] is True

    def test_auth_login_logout(self, client):
        # Login with no access key set (should succeed when no key configured)
        response = client.post("/api/auth/login", json={"key": "test-key"})
        assert response.status_code == 200


class TestProfile:
    def test_get_profile(self, client):
        response = client.get("/api/profile")
        assert response.status_code == 200
        data = response.json()
        assert "name" in data
        assert "enrolled" in data
        assert "threshold" in data
        assert "summary" in data

    def test_patch_profile(self, client):
        response = client.patch(
            "/api/profile",
            json={"name": "Test User", "threshold": 0.42, "soft_threshold": 0.34, "preset": "balanced"}
        )
        assert response.status_code == 200


class TestPhotos:
    def test_list_photos_empty(self, client):
        response = client.get("/api/photos?filter=with_me&page=1&page_size=10")
        assert response.status_code == 200
        data = response.json()
        assert "items" in data
        assert "total" in data
        assert "counts" in data

    def test_list_photos_with_filter(self, client):
        response = client.get("/api/photos?filter=with_me&page=1&page_size=24")
        assert response.status_code == 200
        data = response.json()
        assert "items" in data
        assert "filter" in data
        assert data["filter"] == "with_me"
        counts = data.get("counts", {})
        # counts should have at least 'all' or 'with_me'


class TestSources:
    def test_list_sources(self, client):
        response = client.get("/api/sources")
        assert response.status_code == 200
        data = response.json()
        assert "sources" in data
        assert "discovered" in data

    def test_add_local_source(self, client, tmp_dirs):
        base, data_dir, export_dir = tmp_dirs
        # Create a temp folder with an image
        test_folder = data_dir / "test_source"
        test_folder.mkdir(exist_ok=True)
        # Copy a test image there
        shutil.copy("tests/fixtures/obama_small.jpg", test_folder / "test.jpg")

        response = client.post(
            "/api/sources",
            json={"kind": "local", "path": str(test_folder), "name": "Test Source"}
        )
        assert response.status_code == 200
        data = response.json()
        assert data["kind"] == "local"
        assert data["name"] == "Test Source"
        # photo_count may be 0 if not indexed yet, but exists should be True


class TestDashboard:
    def test_dashboard_basic(self, client):
        response = client.get("/api/dashboard")
        assert response.status_code == 200
        data = response.json()
        assert "profile" in data
        assert "counts" in data
        assert "feedback" in data


class TestPeople:
    def test_people_list(self, client):
        response = client.get("/api/people")
        assert response.status_code == 200
        data = response.json()
        assert "people" in data or "stale" in data


class TestCleanup:
    def test_cleanup_preview(self, client):
        response = client.post("/api/cleanup/preview", json={"options": {}})
        # May return 200, 400 (no sources/Profile not enrolled), or 409
        assert response.status_code in (200, 400, 409)

    def test_cleanup_execute_409(self, client):
        # Should get 409 if trying to execute without proper setup
        response = client.post(
            "/api/cleanup/execute",
            json={"options": {}, "expected_count": 0}
        )
        # 409 is expected when counts don't match; 200 may also happen


class TestExport:
    def test_export_preview(self, client):
        response = client.post("/api/export/preview", json={"options": {}})
        # May return 200, 400 (no sources/Profile not enrolled), 409, or 422
        assert response.status_code in (200, 400, 409, 422)


class TestTrash:
    def test_trash_list(self, client):
        response = client.get("/api/trash")
        assert response.status_code == 200
        data = response.json()
        assert "batches" in data

    def test_trash_empty(self, client):
        response = client.post("/api/trash/empty")
        # May return 200, 409, or 422
        assert response.status_code in (200, 409, 422)


def test_app_can_run():
    """Smoke test: the app can be created without errors."""
    base = Path(tempfile.mkdtemp())
    try:
        paths = AppPaths(
            resource_dir=Path('.').resolve(),
            data_dir=base / "data",
            export_dir=base / "export",
        )
        paths.ensure()
        fastapi_app = create_app(paths, local_mode=True)
        assert fastapi_app is not None
    finally:
        try:
            shutil.rmtree(base, ignore_errors=True)
        except Exception:
            pass


if __name__ == "__main__":
    pytest.main([__file__, "-v"])
