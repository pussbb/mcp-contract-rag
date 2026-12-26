from flask import Flask


def create_app():
    app = Flask(__name__)
    from .auth import bp as auth_blueprint
    from .api import api_bp, register_admin
    from . import catalog
    app.register_blueprint(auth_blueprint, url_prefix="/auth")
    app.register_blueprint(api_bp)
    app.register_blueprint(catalog.bp)
    register_admin(app)

    @app.route("/")
    def index():
        """Home page."""
        return "ok"

    return app
