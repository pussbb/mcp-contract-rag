from fastapi import FastAPI

from app.routers import api_router, items
from app.routers.health import router as health_router


def create_app() -> FastAPI:
    app = FastAPI(title="Demo shop")
    app.include_router(api_router, prefix="/api/v1")
    # The same router under a second prefix gives every route twice.
    app.include_router(items.router, prefix="/legacy", tags=["legacy"])
    app.include_router(health_router)

    @app.get("/", summary="Home")
    async def index():
        return {"ok": True}

    return app


app = create_app()
