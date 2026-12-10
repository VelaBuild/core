<?php

namespace VelaBuild\Core\Http\Controllers\Public;

use VelaBuild\Core\Helpers\MetaTagsHelper;
use VelaBuild\Core\Http\Controllers\Controller;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use Illuminate\Http\Request;

class CategoryController extends Controller
{
    public function index()
    {
        try {
            $categories = Category::orderBy('order_by', 'asc')
                ->orderBy('name', 'asc')
                ->get();
        } catch (\Illuminate\Database\QueryException | \PDOException $e) {
            abort(503, 'Content unavailable');
        }

        $metaTags = MetaTagsHelper::forCategoriesIndex();
        // Categories with no published posts behind them are empty shells.
        $velaRobots = ($categories->isEmpty() || !Content::where('status', 'published')->exists())
            ? 'noindex, follow' : null;

        return view(vela_template_view('categories_index'), compact('categories', 'metaTags', 'velaRobots'));
    }

    public function show($slug)
    {
        try {
            $categories = Category::all();
            $category = null;

            foreach ($categories as $cat) {
                if (strtolower(\Illuminate\Support\Str::slug($cat->name)) === strtolower($slug)) {
                    $category = $cat;
                    break;
                }
            }

            if (!$category) {
                abort(404);
            }

            $posts = Content::where('status', 'published')
                ->whereHas('categories', function ($query) use ($category) {
                    $query->where('vela_categories.id', $category->id);
                })
                ->orderByRaw('COALESCE(published_at, created_at) DESC')
                ->paginate(12);

            $categories = Category::orderBy('order_by', 'asc')
                ->orderBy('name', 'asc')
                ->get();
        } catch (\Illuminate\Database\QueryException | \PDOException $e) {
            abort(503, 'Content unavailable');
        }

        $metaTags = MetaTagsHelper::forCategory($category);
        // An empty listing is what Google reports as a "soft 404". Keep it
        // out of the index until it has something in it; links still count.
        $velaRobots = $posts->isEmpty() ? 'noindex, follow' : null;

        return view(vela_template_view('categories_show'), compact('category', 'posts', 'categories', 'metaTags', 'velaRobots'));
    }
}
