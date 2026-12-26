from fastapi import APIRouter

router = APIRouter(prefix="/admin", tags=["admin"])

from . import reports  # noqa: E402,F401  (adds its routes to the router above)
