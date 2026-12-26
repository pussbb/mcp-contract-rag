from django.urls import include, path
from rest_framework.routers import DefaultRouter, SimpleRouter
from blog.views import PostList, PostViewSet, TagViewSet, login

app_name = "api"
router = SimpleRouter()
router.register(r"posts", PostViewSet, basename="post")
tags = SimpleRouter(trailing_slash=False)
tags.register("tags", TagViewSet, basename="tag")
tag_detail = TagViewSet.as_view({"get": "retrieve"})

urlpatterns = [
    path("login/", login),
    path("post-list/", PostList.as_view()),
    path("tag/<int:pk>/", tag_detail),
    path("", include(router.urls)),
]
urlpatterns += tags.urls
