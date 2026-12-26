from typing import Annotated, Optional

from fastapi import APIRouter, Cookie, Depends, File, Query, Request, UploadFile, status

from ..deps import LimitParam, get_current_user
from ..models import Color, ItemIn, ItemOut

router = APIRouter(prefix="/items", tags=["items"])


@router.get("/", summary="List items", response_model=list[ItemOut])
async def list_items(
    q: Annotated[Optional[str], Query(description="Filter by name.")] = None,
    limit: LimitParam = 20,
    color: Optional[Color] = None,
    session: Annotated[Optional[str], Cookie()] = None,
):
    """Items of the shop, newest first."""
    return []


@router.post("/", response_model=ItemOut, status_code=status.HTTP_201_CREATED)
async def create_item(item: ItemIn, request: Request, user=Depends(get_current_user)):
    """Create an item."""
    return item


@router.get("/{item_id}")
def get_item(item_id: int, verbose: bool = False) -> ItemOut:
    ...


@router.api_route("/{item_id}", methods=["PUT", "PATCH"], deprecated=True)
def replace_item(item_id: int, item: ItemIn):
    ...


@router.post("/{item_id}/photo")
async def upload_photo(item_id: int, photo: Annotated[UploadFile, File(description="JPEG or PNG.")]):
    ...
