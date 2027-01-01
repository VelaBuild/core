<?php

namespace VelaBuild\Core\Helpers;

use VelaBuild\Core\Models\Content;
use VelaBuild\Core\Models\Category;
use VelaBuild\Core\Models\Page;

class MetaTagsHelper
{
    /**
     * Generate meta tags for content
     */
    public static function forContent(Content $content): array
    {
        $appName = app(\VelaBuild\Core\Services\SiteContext::class)->getName();
        $title = $content->translated_title . ' - ' . $appName;
        $description = $content->translated_description
            ? self::shortened($content->translated_description)
            : 'Explore content on ' . $appName . '.';
        $keywords = $content->keyword
            ? $content->keyword
            : $appName;
        $image = $content->main_image ? $content->main_image->getUrl() : asset('images/hero-image.jpg');
        $url = url('/posts/' . $content->slug);

        return [
            'title' => $title,
            'description' => $description,
            'keywords' => $keywords,
            'og_type' => 'article',
            'og_title' => $title,
            'og_description' => $description,
            'og_image' => $image,
            'og_image_alt' => $content->translated_title,
            'og_url' => $url,
            'twitter_title' => $title,
            'twitter_description' => $description,
            'twitter_image' => $image,
            'twitter_image_alt' => $content->translated_title,
            'canonical_url' => $url,
            'article_published_time' => $content->published_at
                ? $content->published_at->toISOString()
                : $content->created_at->toISOString(),
            'article_modified_time' => $content->updated_at->toISOString(),
            'article_author' => $appName,
            'article_section' => $content->categories->first()->translated_name ?? null,
            'article_tags' => $content->categories->pluck('translated_name')->implode(', '),
        ];
    }

    /**
     * A description as a search result can show it: whole when it is about that long, else its first
     * sentences that fit, else cut between two words. Never "shows the price on scr...".
     */
    public static function shortened(string $text, int $limit = 170): string
    {
        $text = trim((string) preg_replace('/\s+/u', ' ', $text));
        // Stored that way by earlier versions: what is left of the last word goes.
        $text = (string) preg_replace('/\s+\S*\.{3,}$/u', '…', $text);
        if (mb_strlen($text) > $limit) {
            $start = mb_substr($text, 0, $limit + 2);
            $text = preg_match('/^.{69,}[.!?](?=\s\p{Lu})/us', $start, $whole) === 1
                ? $whole[0]
                : preg_replace('/\s+\S*$/u', '', mb_substr($text, 0, $limit)) . '…';
        }

        return (string) preg_replace('/[\s,;:.–—-]+…$/u', '…', $text);
    }

    /**
     * The article as schema.org data, ready to print inside a script tag.
     *
     * @param array<string, mixed> $metaTags from forContent()
     */
    public static function articleSchema(Content $content, array $metaTags): string
    {
        $site = [
            '@type' => 'Organization',
            'name' => $metaTags['article_author'],
            'url' => url('/'),
        ];

        return (string) json_encode(array_filter([
            '@context' => 'https://schema.org',
            '@type' => 'BlogPosting',
            'headline' => $content->translated_title,
            'description' => $content->translated_description,
            'image' => $content->main_image ? $metaTags['og_image'] : null,
            'datePublished' => $metaTags['article_published_time'],
            'dateModified' => $metaTags['article_modified_time'],
            'author' => $site,
            'publisher' => $site,
            'articleSection' => $metaTags['article_section'],
            'mainEntityOfPage' => $metaTags['canonical_url'],
        ]), JSON_HEX_TAG | JSON_HEX_AMP | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /**
     * A page's own schema.org objects, ready to print inside a script tag.
     *
     * @param array<int, array<string, mixed>> $objects
     */
    public static function pageSchema(array $objects): string
    {
        return (string) json_encode(['@context' => 'https://schema.org', '@graph' => array_values($objects)], JSON_HEX_TAG | JSON_HEX_AMP | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    }

    /**
     * The schema.org objects a page prints: those stored with it and, on the homepage, the company
     * the website belongs to, unless the stored ones already describe a business.
     *
     * @return array<int, array<string, mixed>>
     */
    public static function pageObjects(Page $page): array
    {
        $objects = is_array($page->structured_data) ? array_values($page->structured_data) : [];
        $name = app(\VelaBuild\Core\Services\SiteContext::class)->getName();
        if ($page->slug !== 'home' || in_array(trim($name), ['', 'Laravel'], true)) {
            return $objects;
        }
        $types = array_merge([], ...array_map(fn ($object) => (array) ($object['@type'] ?? []), $objects));
        $aboutThePage = ['WebPage', 'WebSite', 'BreadcrumbList', 'FAQPage', 'ItemList', 'ImageObject', 'VideoObject', 'Product', 'Service', 'SoftwareApplication', 'WebApplication'];
        if (array_diff($types, $aboutThePage) !== []) {
            return $objects;
        }
        $icon = 'storage/pwa-icons/icon-512x512.png';
        $objects[] = array_filter(['@type' => 'Organization', 'name' => $name, 'url' => url('/'), 'logo' => file_exists(public_path($icon)) ? asset($icon) : null]);
        if (!in_array('WebSite', $types, true)) {
            $objects[] = ['@type' => 'WebSite', 'name' => $name, 'url' => url('/')];
        }

        return $objects;
    }

    /**
     * Generate meta tags for category
     */
    public static function forCategory(Category $category): array
    {
        $appName = app(\VelaBuild\Core\Services\SiteContext::class)->getName();
        $title = $category->translated_name . ' - ' . $appName;
        $description = 'Browse ' . $category->translated_name . ' articles.';
        $keywords = $category->translated_name;
        $image = $category->main_image ? $category->main_image->getUrl() : asset('images/hero-image.jpg');
        $url = url('/categories/' . \Str::slug($category->name));

        return [
            'title' => $title,
            'description' => $description,
            'keywords' => $keywords,
            'og_type' => 'website',
            'og_title' => $title,
            'og_description' => $description,
            'og_image' => $image,
            'og_image_alt' => $category->translated_name . ' Articles',
            'og_url' => $url,
            'twitter_title' => $title,
            'twitter_description' => $description,
            'twitter_image' => $image,
            'twitter_image_alt' => $category->translated_name . ' Articles',
            'canonical_url' => $url,
        ];
    }

    /**
     * Generate meta tags for home page
     */
    public static function forHome(): array
    {
        $appName = app(\VelaBuild\Core\Services\SiteContext::class)->getName();

        return [
            'title' => $appName,
            'description' => 'Welcome to ' . $appName . '.',
            'keywords' => $appName,
            'og_type' => 'website',
            'og_title' => $appName,
            'og_description' => 'Welcome to ' . $appName . '.',
            'og_image' => asset('images/hero-image.jpg'),
            'og_image_alt' => $appName,
            'og_url' => url('/'),
            'twitter_title' => $appName,
            'twitter_description' => 'Welcome to ' . $appName . '.',
            'twitter_image' => asset('images/hero-image.jpg'),
            'twitter_image_alt' => $appName,
            'canonical_url' => url('/'),
        ];
    }

    /**
     * Generate meta tags for articles index
     */
    public static function forArticlesIndex(): array
    {
        $appName = app(\VelaBuild\Core\Services\SiteContext::class)->getName();
        $title = 'All Articles - ' . $appName;

        return [
            'title' => $title,
            'description' => 'Browse all articles on ' . $appName . '.',
            'keywords' => 'articles, ' . $appName,
            'og_type' => 'website',
            'og_title' => $title,
            'og_description' => 'Browse all articles on ' . $appName . '.',
            'og_image' => asset('images/hero-image.jpg'),
            'og_image_alt' => $title,
            'og_url' => url('/posts'),
            'twitter_title' => $title,
            'twitter_description' => 'Browse all articles on ' . $appName . '.',
            'twitter_image' => asset('images/hero-image.jpg'),
            'twitter_image_alt' => $title,
            'canonical_url' => url('/posts'),
        ];
    }

    /**
     * Generate meta tags for categories index
     */
    public static function forCategoriesIndex(): array
    {
        $appName = app(\VelaBuild\Core\Services\SiteContext::class)->getName();
        $title = 'Topics - ' . $appName;

        return [
            'title' => $title,
            'description' => 'Explore topics on ' . $appName . '.',
            'keywords' => 'topics, categories, ' . $appName,
            'og_type' => 'website',
            'og_title' => $title,
            'og_description' => 'Explore topics on ' . $appName . '.',
            'og_image' => asset('images/hero-image.jpg'),
            'og_image_alt' => $title,
            'og_url' => url('/categories'),
            'twitter_title' => $title,
            'twitter_description' => 'Explore topics on ' . $appName . '.',
            'twitter_image' => asset('images/hero-image.jpg'),
            'twitter_image_alt' => $title,
            'canonical_url' => url('/categories'),
        ];
    }
}
