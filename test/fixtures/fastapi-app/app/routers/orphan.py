"""A router that nobody includes: indexed, but marked as not mounted."""
from fastapi import APIRouter

router = APIRouter(prefix="/orphan")


@router.get("/lost")
def lost():
    ...
