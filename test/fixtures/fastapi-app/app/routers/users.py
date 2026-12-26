from fastapi import APIRouter, Depends

from app import deps, models

router = APIRouter(dependencies=[Depends(deps.get_current_user)])


@router.get("/me", response_model=models.UserOut)
def me(user: str = Depends(deps.get_current_user)):
    """The signed-in user."""
    ...


@router.get("/{user_id}/files/{file_path:path}")
def user_file(user_id: int, file_path: str):
    ...
