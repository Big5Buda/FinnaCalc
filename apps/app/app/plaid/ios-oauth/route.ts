export function GET() {
    return new Response("Open FinnaCalc on your iPhone to finish connecting your bank.", {
        headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
        },
    })
}
