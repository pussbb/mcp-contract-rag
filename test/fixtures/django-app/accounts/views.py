from django.contrib.auth.decorators import login_required
from django.contrib.auth.mixins import LoginRequiredMixin
from django.http import HttpResponse
from django.views import View
from django.views.decorators.http import require_http_methods, require_POST


def history(request, page_slug, page_id):
    """Changes of a page."""
    return HttpResponse(request.GET.get("since"))


class BaseEdit(View):
    def get(self, request, **kwargs):
        """Show the form."""
        return HttpResponse("")


class EditView(LoginRequiredMixin, BaseEdit):
    def post(self, request, **kwargs):
        return HttpResponse(self.request.POST["title"])


def comments(request, *args, page_number=1):
    return HttpResponse("")


@login_required
@require_POST
def charge(request):
    return HttpResponse("")


@require_http_methods(["GET", "HEAD"])
def about(request):
    return HttpResponse("")
