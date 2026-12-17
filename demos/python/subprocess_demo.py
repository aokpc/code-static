# 実行方法: python demos/python/subprocess_demo.py
# subprocess で子プロセス (同じ Python の -c) を実行し、出力を受け取る。
import subprocess
import sys


def main():
    result = subprocess.run(
        [sys.executable, "-c", "print('hello from child'); print(6 * 7)"],
        capture_output=True,
        text=True,
        timeout=30,
    )
    print(f"child stdout:\n{result.stdout}", end="")
    print(f"child returncode: {result.returncode}")
    assert result.returncode == 0
    assert "hello from child" in result.stdout
    assert "42" in result.stdout
    print("DEMO_OK subprocess")


if __name__ == "__main__":
    main()
