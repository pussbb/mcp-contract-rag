from typing import Annotated

from fastapi import Header, HTTPException, Query

LimitParam = Annotated[int, Query(description="Page size.", le=100)]


def get_current_user(authorization: Annotated[str, Header(description="Bearer token.")]):
    """The user behind the token."""
    if not authorization:
        raise HTTPException(401)
    return authorization


def require_admin():
    return True
