from flask import Blueprint

bp = Blueprint("catalog", __name__)


@bp.route("/catalog/<path:slug>")
def show(slug: str) -> str:
    return slug
