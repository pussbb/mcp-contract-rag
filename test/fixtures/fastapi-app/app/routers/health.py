from fastapi import APIRouter

router = APIRouter()


@router.get("/health", summary="Health check")
@router.head("/health", include_in_schema=False)
def health():
    return "ok"
