from fastapi import Depends

from app.deps import require_admin
from app.routers.admin import router


@router.get("/reports/{year}", dependencies=[Depends(require_admin)], tags=["reports"])
def yearly_report(year: int, currency: str = "EUR"):
    """Sales of a year."""
    ...


@router.delete("/reports/{year}", status_code=204)
def delete_report(year: int):
    ...
