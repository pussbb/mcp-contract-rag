from enum import Enum
from typing import Optional

from pydantic import BaseModel, Field


class Color(str, Enum):
    red = "red"
    blue = "blue"


class ItemBase(BaseModel):
    name: str = Field(description="Shown in the shop.")


class ItemIn(ItemBase):
    """A new item."""
    price: float = Field(..., description="Price in euros.")
    tags: list[str] = Field(default_factory=list)
    note: Optional[str] = None


class ItemOut(ItemBase):
    id: int


class UserOut(BaseModel):
    id: int
    email: str
