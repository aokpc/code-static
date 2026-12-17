# 実行方法: python demos/python/threading_demo.py
# threading + queue: ワーカースレッド3本が仕事を処理し、結果を集める。
import queue
import threading


def worker(name, jobs, results):
    while True:
        job = jobs.get()
        try:
            if job is None:  # 終了シグナル
                return
            results.put((name, job, job * job))
        finally:
            jobs.task_done()


def main():
    jobs = queue.Queue()
    results = queue.Queue()
    threads = [
        threading.Thread(target=worker, args=(f"worker-{i}", jobs, results))
        for i in range(3)
    ]
    for thread in threads:
        thread.start()
    for n in range(1, 11):
        jobs.put(n)
    for _ in threads:
        jobs.put(None)
    jobs.join()
    for thread in threads:
        thread.join()

    collected = sorted(results.get() for _ in range(10))
    # collected は (worker名, 入力, 二乗)。入力順に並べ直して確認する。
    by_input = sorted(collected, key=lambda item: item[1])
    for name, n, squared in by_input:
        print(f"{name}: {n}^2 = {squared}")
    assert [squared for _name, _n, squared in by_input] == [
        n * n for n in range(1, 11)
    ]
    print("DEMO_OK threading + queue")


if __name__ == "__main__":
    main()
