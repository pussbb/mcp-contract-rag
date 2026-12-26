from functools import wraps
from flask import request
from shop.auth import bp


def login_required(fn):
    @wraps(fn)
    def inner(*a, **k):
        return fn(*a, **k)
    return inner


@bp.route("/login", methods=["GET", "POST"])
def login():
    """Sign in."""
    name = request.form["username"]
    return name + request.args.get("next", "")


@bp.get("/users/<int:user_id>")
@login_required
def user(user_id):
    return request.headers.get("X-Trace")


@bp.route("")
@bp.route("/me/")
def me():
    return "me"
