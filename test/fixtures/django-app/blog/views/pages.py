from django.views.generic import CreateView, ListView


class PostListView(ListView):
    """All posts."""


class PostCreateView(CreateView):
    pass
