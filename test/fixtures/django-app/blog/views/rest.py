from http import HTTPMethod
from rest_framework import generics, serializers, viewsets
from rest_framework.decorators import action, api_view, permission_classes
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.response import Response


class PostSerializer(serializers.Serializer):
    """A post."""
    id = serializers.IntegerField(read_only=True)
    title = serializers.CharField(help_text="Headline.")


class PostViewSet(viewsets.ModelViewSet):
    """Posts."""
    serializer_class = PostSerializer
    permission_classes = [IsAuthenticated]
    lookup_field = "slug"
    http_method_names = ["get", "post", "patch"]

    def list(self, request):
        """List posts."""
        return Response(request.query_params.get("author"))

    @action(detail=True, methods=[HTTPMethod.POST], permission_classes=[AllowAny])
    def publish(self, request, slug=None):
        """Publish a post."""
        return Response()

    @publish.mapping.patch
    def republish(self, request, slug=None):
        return Response()

    @action(detail=False, url_path="by-year/(?P<year>[0-9]+)")
    def by_year(self, request, year):
        return Response()


class TagViewSet(viewsets.ReadOnlyModelViewSet):
    serializer_class = PostSerializer


class PostList(generics.ListCreateAPIView):
    serializer_class = PostSerializer


@api_view(["POST"])
@permission_classes([AllowAny])
def login(request):
    return Response(request.data.get("username"))
