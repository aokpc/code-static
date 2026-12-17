# 実行方法: python demos/python/pygame_demo.py
# pygame ウィンドウに跳ねる円を描く。クリックで色が変わる。
# 600 フレーム (約10秒) で自動終了。Esc / ウィンドウを閉じても終了。
import pygame

WIDTH, HEIGHT = 480, 320
MAX_FRAMES = 600
COLORS = [(80, 160, 255), (255, 140, 80), (120, 220, 120), (230, 120, 200)]


def main():
    pygame.init()
    screen = pygame.display.set_mode((WIDTH, HEIGHT))
    pygame.display.set_caption("pygame demo")
    clock = pygame.time.Clock()
    x, y, vx, vy, radius = 80, 80, 4, 3, 28
    color_index = 0
    running = True
    frame = 0
    while running and frame < MAX_FRAMES:
        for event in pygame.event.get():
            if event.type == pygame.QUIT:
                running = False
            elif event.type == pygame.KEYDOWN and event.key == pygame.K_ESCAPE:
                running = False
            elif event.type == pygame.MOUSEBUTTONDOWN:
                color_index = (color_index + 1) % len(COLORS)
                print(f"click at {event.pos}: color -> {COLORS[color_index]}")
        x += vx
        y += vy
        if x < radius or x > WIDTH - radius:
            vx = -vx
            x = max(radius, min(WIDTH - radius, x))
        if y < radius or y > HEIGHT - radius:
            vy = -vy
            y = max(radius, min(HEIGHT - radius, y))
        screen.fill((24, 24, 32))
        pygame.draw.circle(screen, COLORS[color_index], (x, y), radius)
        pygame.display.flip()
        clock.tick(60)
        frame += 1
    pygame.quit()
    print(f"frames: {frame}")
    print("DEMO_OK pygame")


if __name__ == "__main__":
    main()
