from flask import Blueprint
from flask.views import MethodView, View
from flask_restful import Api, Resource

api_bp = Blueprint("api", __name__, url_prefix="/api/")
v1 = Blueprint("v1", __name__, url_prefix="/v1/<lang>")
rest = Api(v1, prefix="/rest")


class ItemAPI(MethodView):
    """Items."""

    def get(self, item_id):
        return "x"

    def delete(self, item_id):
        """Delete an item."""
        return "x"


class Report(View):
    methods = ["GET", "POST"]

    def dispatch_request(self):
        return "x"


class Todo(Resource):
    def get(self, todo_id=None):
        return {}

    def put(self, todo_id=None):
        return {}


def health():
    return "ok"


item_view = ItemAPI.as_view("item")
v1.add_url_rule("/items/<uuid:item_id>", view_func=item_view)
v1.add_url_rule("/report", view_func=Report.as_view("report"))
v1.add_url_rule("/health", "health", health)
rest.add_resource(Todo, "/todos", "/todos/<string:todo_id>")
api_bp.register_blueprint(v1)


def register_admin(app):
    admin = Blueprint("admin", __name__)
    app.register_blueprint(admin, url_prefix="/admin")
    app.add_url_rule("/ping", view_func=health, methods=["POST"], endpoint="ping")

    @app.route("/admin-home")
    def admin_home():
        return "x"
