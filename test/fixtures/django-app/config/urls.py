from django.conf.urls.i18n import i18n_patterns
from django.contrib.auth.decorators import login_required
from django.urls import include, path, re_path
from django.views.generic import TemplateView

from accounts import views as account_views
from accounts.urls import extra_patterns

urlpatterns = [
    path("", TemplateView.as_view(template_name="home.html")),
    path("blog/", include("blog.urls")),
    path("api/v1/", include("blog.api", namespace="v1")),
    path("api/v2/", include("blog.api", namespace="v2")),
    path("credit/", include(extra_patterns)),
    path("<slug:page_slug>-<int:page_id>/", include([
        path("history/", account_views.history),
        path("edit/", login_required(account_views.EditView.as_view())),
    ])),
    re_path(r"^comments/(?:page-(?P<page_number>[0-9]+)/)?$", account_views.comments),
    re_path(r"^archive/([0-9]{4})/$", account_views.comments),
]
urlpatterns += i18n_patterns(path("about/", account_views.about))
