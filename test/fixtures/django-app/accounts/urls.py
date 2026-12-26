from django.urls import path
from . import views

extra_patterns = [
    path("charge/", views.charge),
]
