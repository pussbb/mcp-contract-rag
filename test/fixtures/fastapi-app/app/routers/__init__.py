from fastapi import APIRouter

from . import items
from .admin import router as admin_router
from .users import router as users_router

api_router = APIRouter()
api_router.include_router(items.router)
api_router.include_router(users_router, prefix="/users", tags=["users"])
api_router.include_router(admin_router)
