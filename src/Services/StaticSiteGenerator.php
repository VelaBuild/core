<?php

namespace VelaBuild\Core\Services;

use Illuminate\Support\Facades\Log;
use Illuminate\Support\Str;
use VelaBuild\Core\Helpers\MetaTagsHelper;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Page;
use VelaBuild\Core\Models\PageBlock;
use VelaBuild\Core\Models\PageRow;

class StaticSiteGenerator
{
    protected string $basePath;

    /**
     * Render as a visitor to the public site would see it, not as whoever
     * triggered the regeneration. Run inside an admin request (e.g. "clear
     * cache"), url()/request()->url() would otherwise point at that request —
     * og:url became /admin/cache/clear, and a dev install served from a
     * subdirectory leaked its script path into every asset URL. The real
     * request is restored afterwards.
     *
     * $path is the page's own address: page numbers and share links are built
     * from the address of the request, and with "/" for every page the articles
     * list linked to /?page=2 and every share button shared the home page.
     */
    protected function asVisitor(\Closure $render, string $path = '/'): void
    {
        $root = rtrim((string) config('app.url'), '/');
        if ($root === '') {
            $render();

            return;
        }
        $urls = app('url');
        $previous = app()->bound('request') ? app('request') : null;
        $visitor = \Illuminate\Http\Request::create($root . '/' . ltrim($path, '/'), 'GET');
        app()->instance('request', $visitor);
        $urls->setRequest($visitor);
        $urls->forceRootUrl($root);
        try {
            $render();
        } finally {
            $urls->forceRootUrl(null);
            if ($previous !== null) {
                app()->instance('request', $previous);
                $urls->setRequest($previous);
            }
        }
    }

    public function __construct()
    {
        $this->basePath = config('vela.static.path', resource_path('static'));
    }

    public function generatePage(Page $page): void
    {
        $slug = $page->slug === 'home' ? '' : $page->slug;
        $locale = $page->locale === config('vela.primary_language', 'en') ? '' : $page->locale . '/';
        $this->asVisitor(fn () => $this->renderPage($page), $locale . $slug);
    }

    protected function renderPage(Page $page): void
    {
        // Always write config JSON (even for drafts)
        $this->writeConfigJson($page);

        if ($page->status !== 'published') {
            return;
        }

        // A saved copy is served before the router is asked. On an address the host app answers
        // itself (a shop page that shows this page's text) it would replace that page.
        if ($page->slug !== 'home' && PublicRoutes::takenByHost($page->slug)) {
            $dir = $this->basePath . '/pages/' . $page->slug;
            if ($this->writable()) {
                foreach ([$dir . '/index.html', $dir . '/index.tags', ...(glob($dir . '/translations/*') ?: [])] as $file) {
                    if (is_file($file)) {
                        unlink($file);
                    }
                }
            }

            return;
        }

        // Load rows.blocks relation if not already loaded
        if (!$page->relationLoaded('rows')) {
            $page->load('rows.blocks');
        }

        try {
            $primary = config('vela.primary_language', 'en');
            // Non-primary-locale rows are translation snapshots — they share
            // a slug with the primary row but must NOT overwrite its
            // index.html (which the front-controller serves to the canonical
            // URL). Route them to pages/{slug}/translations/{locale}.html so
            // a future locale-aware front-controller can serve them and the
            // canonical URL keeps the primary content.
            if ($page->locale === $primary) {
                $path        = $this->basePath . '/pages/' . $page->slug . '/index.html';
                $canonicalUrl = url($page->slug === 'home' ? '/' : '/' . $page->slug);
            } else {
                $path        = $this->basePath . '/pages/' . $page->slug . '/translations/' . $page->locale . '.html';
                $canonicalUrl = url('/' . $page->locale . ($page->slug === 'home' ? '' : '/' . $page->slug));
            }
            view()->share('canonicalUrl', $canonicalUrl);
            // Register the same Cache-Tag set PageController would — so the
            // static HTML carries tags identical to a live-rendered response.
            // atomicWrite() flushes these into the `.tags` sidecar.
            cache_tag([
                'site',
                'page:' . $page->id,
                'page:slug:' . $page->slug,
                'locale:' . $page->locale,
            ]);
            // A translation renders in its own language, as a visitor to
            // /fr/about would get it: <html lang>, the menu's /fr/ links and
            // the theme's own text. Without this the French page said
            // lang="en" and its menu led back to the English site.
            $html = $this->inLocale($page->locale, fn () => view(vela_template_view('page'), ['page' => $page])->render());
            $html = \VelaBuild\Core\Services\LocalizedLinks::rewrite($html, (string) $page->locale, $page->slug === 'home' ? '' : $page->slug);
            $this->atomicWrite($path, $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render page ' . $page->slug . ': ' . $e->getMessage());
        }
    }

    /** Run $render with the app (and the localisation package) set to $locale. */
    private function inLocale(?string $locale, \Closure $render): string
    {
        $original = app()->getLocale();
        if (!$locale || $locale === $original) {
            return $render();
        }
        $localization = app('laravellocalization');
        $originalCurrent = $localization->getCurrentLocale();
        app()->setLocale($locale);
        $localization->setLocale($locale);
        try {
            return $render();
        } finally {
            $localization->setLocale($originalCurrent);
            app()->setLocale($original);   // the package's setLocale also sets the app's
        }
    }

    public function writeConfigJson(Page $page): void
    {
        // pages/{slug}/config.json is the source page's; translations share the
        // slug and would overwrite it (and the importer would then read them back
        // as the source). Translations are rebuilt from the source instead.
        if ($page->locale !== config('vela.primary_language', 'en')) {
            return;
        }
        if (!$page->relationLoaded('rows')) {
            $page->load('rows.blocks');
        }

        $rows = $page->rows->map(function ($row) {
            return [
                'name'      => $row->name,
                'css_class' => $row->css_class,
                ...array_filter($row->only(PageRow::LOOK), fn ($value) => $value !== null),
                'order'     => $row->order_column,
                'blocks'    => $row->blocks->map(function ($block) {
                    return [
                        'column_index' => $block->column_index,
                        'column_width' => $block->column_width,
                        'order'        => $block->order_column,
                        'type'         => $block->type,
                        'content'      => $block->content,
                        'settings'     => $block->settings,
                        ...array_filter($block->only(PageBlock::LOOK), fn ($value) => $value !== null),
                    ];
                })->values()->toArray(),
            ];
        })->values()->toArray();

        $config = [
            'type'             => 'page',
            'id'               => $page->id,
            'title'            => $page->title,
            'slug'             => $page->slug,
            'locale'           => $page->locale,
            'status'           => $page->status,
            'meta_title'       => $page->meta_title,
            'meta_description' => $page->meta_description,
            'custom_css'       => $page->custom_css,
            'custom_js'        => $page->custom_js,
            'order_column'     => $page->order_column,
            'parent_id'        => $page->parent_id,
            'rows'             => $rows,
            'last_modified'    => $page->updated_at->toISOString(),
        ];

        $this->atomicWrite(
            $this->basePath . '/pages/' . $page->slug . '/config.json',
            json_encode($config, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
        );
    }

    public function generateContent(Content $content): void
    {
        $this->asVisitor(fn () => $this->renderContent($content), '/posts/' . $content->slug);
    }

    protected function renderContent(Content $content): void
    {
        // Always write config JSON
        $this->writeContentConfigJson($content);

        if ($content->status !== 'published' || $content->type !== 'post') {
            return;
        }

        $post = $content;

        $relatedPosts = Content::where('status', 'published')
            ->where('type', 'post')
            ->where('id', '!=', $post->id)
            ->whereHas('categories', function ($query) use ($post) {
                $query->whereIn('vela_categories.id', $post->categories->pluck('id'));
            })
            ->limit(3)
            ->get();

        $categories = Category::orderBy('order_by', 'asc')
            ->orderBy('name', 'asc')
            ->get();

        $metaTags = MetaTagsHelper::forContent($post);

        try {
            view()->share('canonicalUrl', url('/posts/' . $content->slug));
            $html = view(vela_template_view('article'), compact('post', 'relatedPosts', 'categories', 'metaTags'))->render();
            $this->atomicWrite($this->basePath . '/posts/' . $content->slug . '/index.html', $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render content ' . $content->slug . ': ' . $e->getMessage());
        }
    }

    public function writeContentConfigJson(Content $content): void
    {
        if (!$content->relationLoaded('categories')) {
            $content->load('categories');
        }

        $categorySlugs = $content->categories->map(function ($cat) {
            return Str::slug($cat->name);
        })->values()->toArray();

        // Capture media URLs so a fresh-DB import can re-attach the same
        // assets via addMediaFromUrl. Without this, recovery rebuilds posts
        // with no featured/gallery images.
        $mainImage = $content->getMedia('main_image')->last();
        $galleryUrls = $content->getMedia('gallery')->map(fn ($m) => $m->getUrl())->values()->toArray();
        $contentImageUrls = $content->getMedia('content_images')->map(fn ($m) => $m->getUrl())->values()->toArray();

        $config = [
            'type'              => 'post',
            'id'                => $content->id,
            'title'             => $content->title,
            'slug'              => $content->slug,
            'description'       => $content->description,
            'keyword'           => $content->keyword,
            'content'           => $content->content,
            'status'            => $content->status,
            'author_id'         => $content->author_id,
            'categories'        => $categorySlugs,
            'main_image_url'    => $mainImage ? $mainImage->getUrl() : null,
            'gallery_urls'      => $galleryUrls,
            'content_image_urls' => $contentImageUrls,
            'published_at'      => $content->published_at ? $content->published_at->toISOString() : null,
            'last_modified'     => $content->updated_at->toISOString(),
        ];

        $this->atomicWrite(
            $this->basePath . '/posts/' . $content->slug . '/config.json',
            json_encode($config, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
        );
    }

    public function generateHomePage(): void
    {
        $this->asVisitor(fn () => $this->renderHomePage());
    }

    protected function renderHomePage(): void
    {
        // Check for a PageBuilder homepage first
        $homePage = Page::where('slug', 'home')
            ->where('status', 'published')
            ->with(['rows.blocks'])
            ->first();

        // If there's no DB-backed home page, don't clobber an existing static
        // home/index.html (the admin never authored one, so anything on disk
        // was hand-built by the developer and is the source of truth).
        // Regens triggered by post/category saves shouldn't overwrite it.
        $homeStaticPath = $this->basePath . '/home/index.html';
        if (!$homePage && is_file($homeStaticPath)) {
            return;
        }

        try {
            view()->share('canonicalUrl', url('/'));
            if ($homePage) {
                $page = $homePage;
                $html = view(vela_template_view('page'), compact('page'))->render();
            } else {
                $homeView = vela_template_view('home');
                $isWelcomeFallback = ($homeView === 'vela::public.home');

                if (!$isWelcomeFallback) {
                    $latestPosts = Content::where('status', 'published')
                        ->where('type', 'post')
                        ->orderByRaw('COALESCE(published_at, created_at) DESC')
                        ->limit(6)
                        ->get();

                    $categories = Category::orderBy('order_by', 'asc')
                        ->orderBy('name', 'asc')
                        ->get();

                    $featuredPosts = Content::where('status', 'published')
                        ->where('type', 'post')
                        ->orderByRaw('COALESCE(published_at, created_at) DESC')
                        ->limit(3)
                        ->get();

                    $metaTags = MetaTagsHelper::forHome();

                    $html = view($homeView, compact('latestPosts', 'categories', 'featuredPosts', 'metaTags'))->render();
                } else {
                    // Welcome fallback inside theme layout
                    $html = view('vela::public.welcome')->render();
                }
            }

            $this->atomicWrite($this->basePath . '/home/index.html', $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render home page: ' . $e->getMessage());
        }
    }

    public function generatePostsIndex(): void
    {
        $this->asVisitor(fn () => $this->renderPostsIndex(), '/posts');
    }

    protected function renderPostsIndex(): void
    {
        // Use paginate() so the view's $posts->hasPages() / ->links() calls
        // have the right object type. Static page 1 ships with the cache;
        // subsequent pages still resolve dynamically via PostController.
        $posts = Content::where('status', 'published')
            ->where('type', 'post')
            ->orderByRaw('COALESCE(published_at, created_at) DESC')
            ->paginate(12);

        $categories = Category::orderBy('order_by', 'asc')
            ->orderBy('name', 'asc')
            ->get();

        $metaTags = MetaTagsHelper::forArticlesIndex();

        try {
            $velaRobots = $posts->isEmpty() ? 'noindex, follow' : null;
            view()->share('canonicalUrl', url('/posts'));
            $html = view(vela_template_view('articles'), compact('posts', 'categories', 'metaTags', 'velaRobots'))->render();
            $this->atomicWrite($this->basePath . '/posts/index.html', $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render posts index: ' . $e->getMessage());
        }
    }

    public function writeCategoryConfigJson(Category $category): void
    {
        $imageUrl = null;
        if (method_exists($category, 'getMedia')) {
            $media = $category->getMedia('image')->last();
            if ($media) {
                $imageUrl = $media->getUrl();
            }
        }

        $config = [
            'type'          => 'category',
            'id'            => $category->id,
            'name'          => $category->name,
            'slug'          => Str::slug($category->name),
            'icon'          => $category->icon,
            'order_by'      => $category->order_by,
            'image_url'     => $imageUrl,
            'last_modified' => $category->updated_at ? $category->updated_at->toISOString() : null,
        ];

        $this->atomicWrite(
            $this->basePath . '/categories/' . Str::slug($category->name) . '/config.json',
            json_encode($config, JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)
        );
    }

    public function generateCategoryPage(Category $category): void
    {
        $this->asVisitor(fn () => $this->renderCategoryPage($category), '/categories/' . Str::slug($category->name));
    }

    protected function renderCategoryPage(Category $category): void
    {
        $this->writeCategoryConfigJson($category);


        $posts = Content::where('status', 'published')
            ->where('type', 'post')
            ->whereHas('categories', function ($query) use ($category) {
                $query->where('vela_categories.id', $category->id);
            })
            ->orderByRaw('COALESCE(published_at, created_at) DESC')
            // Paginated for the same reason the posts index is: the view asks
            // the result for hasPages(), which a plain collection cannot
            // answer, so every category threw on render and the site was left
            // without a single category snapshot.
            ->paginate(12);

        $categories = Category::orderBy('order_by', 'asc')
            ->orderBy('name', 'asc')
            ->get();

        $metaTags = MetaTagsHelper::forCategory($category);

        try {
            view()->share('canonicalUrl', url('/categories/' . Str::slug($category->name)));
            $velaRobots = $posts->isEmpty() ? 'noindex, follow' : null;
            $html = view(vela_template_view('categories_show'), compact('category', 'posts', 'categories', 'metaTags', 'velaRobots'))->render();
            $this->atomicWrite($this->basePath . '/categories/' . Str::slug($category->name) . '/index.html', $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render category ' . $category->name . ': ' . $e->getMessage());
        }
    }

    public function generateCategoriesIndex(): void
    {
        $this->asVisitor(fn () => $this->renderCategoriesIndex(), '/categories');
    }

    protected function renderCategoriesIndex(): void
    {
        $categories = Category::orderBy('order_by', 'asc')
            ->orderBy('name', 'asc')
            ->get();

        $metaTags = MetaTagsHelper::forCategoriesIndex();

        try {
            $velaRobots = ($categories->isEmpty() || !Content::where('status', 'published')->exists())
                ? 'noindex, follow' : null;
            view()->share('canonicalUrl', url('/categories'));
            $html = view(vela_template_view('categories_index'), compact('categories', 'metaTags', 'velaRobots'))->render();
            $this->atomicWrite($this->basePath . '/categories/index.html', $html);
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: failed to render categories index: ' . $e->getMessage());
        }
    }

    public function generateTranslationSnapshot(string $type, string $slug, string $locale, string $html): void
    {
        $html = \VelaBuild\Core\Services\LocalizedLinks::rewrite($html, $locale, match ($type) {
            'page'             => $slug === 'home' ? '' : $slug,
            'post'             => 'posts/' . $slug,
            'posts_index'      => 'posts',
            'category'         => 'categories/' . $slug,
            'categories_index' => 'categories',
            default            => '',
        });
        $path = match ($type) {
            'page'             => $this->basePath . '/pages/' . $slug . '/translations/' . $locale . '.html',
            'post'             => $this->basePath . '/posts/' . $slug . '/translations/' . $locale . '.html',
            'home'             => $this->basePath . '/home/translations/' . $locale . '.html',
            'posts_index'      => $this->basePath . '/posts/translations/' . $locale . '.html',
            'category'         => $this->basePath . '/categories/' . $slug . '/translations/' . $locale . '.html',
            'categories_index' => $this->basePath . '/categories/translations/' . $locale . '.html',
            default            => null,
        };

        if ($path !== null) {
            $this->atomicWrite($path, $html);
        }
    }

    public function removeHtml(string $type, string $slug): void
    {
        $typeDir = $this->resolveTypeDir($type);
        $base = $this->basePath . '/' . $typeDir . '/' . $slug;

        $htmlFile = $base . '/index.html';
        if (is_file($htmlFile) && $this->writable()) {
            unlink($htmlFile);
        }

        $translationsDir = $base . '/translations';
        if (is_dir($translationsDir)) {
            $this->deleteDirectory($translationsDir);
        }
    }

    public function removeAll(string $type, string $slug): void
    {
        $typeDir = $this->resolveTypeDir($type);
        $dir = $this->basePath . '/' . $typeDir . '/' . $slug;

        if (is_dir($dir)) {
            $this->deleteDirectory($dir);
        }
    }

    /**
     * Drop every pre-rendered page.
     *
     * For a change that touches the markup of the whole site — the theme, the
     * sitewide stylesheet, the site's name — this is the honest move. Nothing
     * is stale afterwards: the next visitor to each page is served a freshly
     * rendered one and the file is written back. Regenerating in place instead
     * would render with whatever the changing process booted with, which is
     * the previous theme.
     */
    public function purgeHtml(): void
    {
        foreach (['home', 'posts', 'categories', 'pages'] as $dir) {
            $path = $this->basePath . '/' . $dir;
            if (is_dir($path)) {
                $this->deleteDirectory($path);
            }
        }
    }

    public function regenerateAll(): void
    {
        // Rebuild hashed CSS/JS bundles before rendering so the generated HTML
        // references the latest manifest filenames.
        try {
            app(\VelaBuild\Core\Services\AssetBundler::class)->build();
        } catch (\Throwable $e) {
            Log::error('StaticSiteGenerator: asset bundle build failed: ' . $e->getMessage());
        }

        // Generate synchronously (called from within a job)
        Page::where('status', 'published')
            ->with('rows.blocks')
            ->chunk(50, function ($pages) {
                foreach ($pages as $page) {
                    $this->generatePage($page);
                }
            });

        // Also write config for non-published pages
        Page::where('status', '!=', 'published')
            ->with('rows.blocks')
            ->chunk(50, function ($pages) {
                foreach ($pages as $page) {
                    $this->writeConfigJson($page);
                }
            });

        Content::where('status', 'published')
            ->where('type', 'post')
            ->chunk(50, function ($posts) {
                foreach ($posts as $post) {
                    $this->generateContent($post);
                }
            });

        $this->generateHomePage();
        $this->generatePostsIndex();

        Category::chunk(50, function ($categories) {
            foreach ($categories as $category) {
                $this->generateCategoryPage($category);
            }
        });

        $this->generateCategoriesIndex();
    }

    private function resolveTypeDir(string $type): string
    {
        return match ($type) {
            'page'             => 'pages',
            'post'             => 'posts',
            'category'         => 'categories',
            'pages'            => 'pages',
            'posts'            => 'posts',
            'categories'       => 'categories',
            default            => $type,
        };
    }

    /** False when static files are read-only (config vela.static.write). */
    public function writable(): bool
    {
        return (bool) config('vela.static.write', true);
    }

    private function deleteDirectory(string $dir): void
    {
        if (!$this->writable()) {
            return;
        }
        $files = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($files as $file) {
            $file->isDir() ? rmdir($file->getRealPath()) : unlink($file->getRealPath());
        }
        rmdir($dir);
    }

    private function atomicWrite(string $path, string $content): void
    {
        if (!$this->writable()) {
            return;
        }
        $dir = dirname($path);
        if (!is_dir($dir)) {
            mkdir($dir, 0775, true);
        }
        $tmp = $path . '.tmp';
        file_put_contents($tmp, $content);
        @chmod($tmp, 0664);
        rename($tmp, $path);

        // Sidecar `.tags` — same base name, comma-separated Cache-Tag
        // values. The static front-controller reads this before readfile()
        // and emits a `Cache-Tag` header so Cloudflare records the tag ↔ URL
        // mapping for purge-by-tag on lower-tier origins too.
        if (str_ends_with($path, '.html')) {
            $tagger = app(\VelaBuild\Core\Services\CacheTagger::class);
            // header(), not all(): the same (hosted: site-namespaced, capped) value
            // a Laravel response would send, so gateway purges match these pages.
            $header = $tagger->header();
            $tagger->clear();
            if ($header !== null) {
                $sidecar = preg_replace('/\.html$/', '.tags', $path);
                file_put_contents($sidecar . '.tmp', $header);
                rename($sidecar . '.tmp', $sidecar);
            }
        }
    }
}
